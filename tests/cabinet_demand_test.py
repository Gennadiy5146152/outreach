"""Real TL requests with a fake clock/transport: no Telegram network or sends."""
import asyncio
import json
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'deploy/telegram-connection'))
import cabinet_demand as d
from demand_core import scan, load_registry
from telethon import TelegramClient, errors, functions, types

UTC = timezone.utc
NOW = datetime(2026, 12, 2, 6, tzinfo=UTC)
GROUP = {'id': 1234, 'username': 'car_chat', 'aliases': ['car_chat'], 'title': 'Cars'}


def resolved(gid=1234):
    chat = types.Channel(id=gid, title='Cars', photo=types.ChatPhotoEmpty(), date=NOW,
                         access_hash=99, username='car_chat', megagroup=True)
    return types.contacts.ResolvedPeer(types.PeerChannel(gid), [chat], [])


class Database:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass

    async def execute(self, *args):
        return NS(fetchone=AsyncMock(return_value=None))


class WatchTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = d.Store(Path(self.tmp.name) / 'watch')
        self.watch = d.DemandWatch.__new__(d.DemandWatch)
        self.watch.store = self.store
        self.watch.groups = [GROUP]
        self.watch.row = {'id': d.CONNECTION}
        self.watch.worker = NS(db=AsyncMock(side_effect=Database))
        self.watch.check_scope = AsyncMock()
        self.watch.last_request_mono = None
        self.watch.client = AsyncMock(return_value=resolved())

    async def test_minute_is_between_actual_requests_and_survives_restart(self):
        seconds = [0.0]
        calls = []

        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return NOW + timedelta(seconds=seconds[0])

        async def sleep(delay):
            seconds[0] += delay

        async def network(request):
            calls.append(seconds[0])
            return resolved()

        self.watch.client.side_effect = network
        transport = d.PublicTransport(self.watch)
        with patch.object(d, 'datetime', Clock), patch.object(d.time, 'monotonic', side_effect=lambda: seconds[0]), patch.object(d.asyncio, 'sleep', side_effect=sleep):
            await transport.resolve_group(GROUP)
            await transport.resolve_group(GROUP)
            # A fresh in-memory watcher still observes the durable last request.
            self.watch.last_request_mono = None
            await transport.resolve_group(GROUP)
        self.assertEqual(calls, [0, 60, 120])

    async def test_writes_private_history_and_unverified_groups_are_denied(self):
        transport = d.PublicTransport(self.watch)
        requests = [functions.messages.SendMessageRequest(types.InputPeerSelf(), 'x', random_id=1),
                    functions.messages.GetHistoryRequest(types.InputPeerUser(1, 2), 0, None, 0, 1, 0, 0, 0),
                    functions.messages.GetHistoryRequest(types.InputPeerChannel(1234, 99), 0, None, 0, 1, 0, 0, 0),
                    functions.contacts.ResolveUsernameRequest('unknown_chat'),
                    functions.channels.JoinChannelRequest(types.InputChannel(1234, 99))]
        for request in requests:
            with self.assertRaises(d.DemandError):
                await transport(request)
        self.watch.client.assert_not_awaited()
        with self.assertRaises(d.DemandError):
            transport.allow(GROUP, 'car_chat', resolved(999))

    async def test_scan_waits_outside_rpc_timeout_and_preserves_checkpoint(self):
        self.watch.wait_turn = AsyncMock()
        page = types.messages.Messages(messages=[types.Message(id=5, peer_id=types.PeerChannel(1234),
            date=NOW, message='Где оклеить авто в Москве?', from_id=types.PeerUser(8))],
            chats=[], users=[types.User(id=8, username='driver88')], topics=[])
        self.watch.client.side_effect = [resolved(), page]
        original_wait = asyncio.wait_for
        timeouts = []

        async def wait(awaitable, timeout):
            timeouts.append(timeout)
            return await original_wait(awaitable, timeout)

        with patch.object(d.asyncio, 'wait_for', side_effect=wait):
            output = await scan(d.PublicTransport(self.watch), self.store, [GROUP], now=NOW)
        self.assertEqual(timeouts, [20, 20])
        self.assertEqual(output['coverage']['complete'], 1)
        self.assertEqual(self.store.read()['groups']['1234']['watermark_id'], 5)
        self.assertEqual(len(self.store.read()['candidates']), 1)
        self.assertFalse(next(iter(self.store.read()['candidates'].values()))['qualified'])

    async def test_flood_blocks_same_client_and_persists_for_restart(self):
        gate = d.AccountGate(self.store)
        client = d.AccountClient('', 1, 'a' * 32)
        client.account_gate = gate
        with patch.object(TelegramClient, '__call__', new=AsyncMock(side_effect=errors.FloodWaitError(None, capture=125))) as network:
            with self.assertRaises(errors.FloodWaitError):
                await client(functions.help.GetConfigRequest())
            with self.assertRaises(d.LocalBackoff):
                await client(functions.help.GetConfigRequest())
            self.assertEqual(network.await_count, 1)
        self.assertFalse(d.AccountGate(self.store).allowed())

    async def test_flood_persistence_failure_keeps_account_latched(self):
        gate = d.AccountGate(self.store)
        client = d.AccountClient('', 1, 'a' * 32)
        client.account_gate = gate
        with patch.object(self.store, 'put', side_effect=OSError()), patch.object(TelegramClient, '__call__', new=AsyncMock(side_effect=errors.FloodWaitError(None, capture=125))):
            with self.assertRaises(errors.FloodWaitError):
                await client(functions.help.GetConfigRequest())
            with self.assertRaises(d.LocalBackoff):
                await client(functions.help.GetConfigRequest())

    async def test_local_backoff_aborts_all_remaining_groups(self):
        self.watch.wait_turn = AsyncMock(side_effect=d.LocalBackoff('blocked'))
        groups = [GROUP, {**GROUP, 'id': 999}]
        output = await scan(d.PublicTransport(self.watch), self.store, groups, now=NOW)
        self.assertTrue(output['account_aborted'])
        self.assertEqual(output['coverage']['not_attempted'], 1)
        self.watch.client.assert_not_awaited()

    def test_registry_is_pinned_and_account_is_exact(self):
        self.assertEqual(len(load_registry(Path(d.__file__).with_name('demand_registry.json'))), 91)
        row = dict(id=d.CONNECTION, owner_id=d.OWNER, telegram_user_id=d.ACCOUNT_ID, expected_username=d.ACCOUNT)
        self.assertTrue(d.target(row))
        self.assertFalse(d.target({**row, 'telegram_user_id': 407766108}))
        with self.assertRaises(d.DemandError):
            d.DemandWatch(NS(), {**row, 'owner_id': 'other'}, NS())

    def test_only_moscow_scheduled_windows_and_no_late_replay(self):
        self.assertIsNotNone(d.slot(NOW))
        self.assertIsNotNone(d.slot(NOW + timedelta(hours=5)))
        self.assertIsNotNone(d.slot(NOW + timedelta(hours=9)))
        self.assertIsNone(d.slot(NOW + timedelta(minutes=15)))
        self.assertIsNone(d.slot(NOW + timedelta(hours=1)))

    def test_expired_flood_wait_does_not_require_worker_restart(self):
        gate = d.AccountGate(self.store)
        past = datetime.now(UTC) - timedelta(seconds=1)
        gate.latched = past
        self.store.put('account-backoff.json', {'blocked_until': past.isoformat()})
        self.assertTrue(gate.allowed())
