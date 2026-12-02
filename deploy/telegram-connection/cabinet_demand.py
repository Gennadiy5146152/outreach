"""Explicitly enabled public-group watcher on Artem's existing live connection.

No session copying, second connection, joins, private history or delivery API.
The control files are server-only, alongside the worker's private volume.
"""
import asyncio
import json
import os
import stat
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from telethon import TelegramClient, errors, functions, types
from demand_core import AccountBackoff, BudgetExceeded, DemandError, load_registry, scan
from cabinet_media import rpc_allowed

UTC = timezone.utc
MSK = timezone(timedelta(hours=3))
CONNECTION = 'd7319fbd-080c-48ac-bdca-f25bad05d559'
OWNER = '63a9af1b-c44c-4131-8a9c-1a251fc076ea'
ACCOUNT_ID = 410358822
ACCOUNT = 'baranecartem'
PACE = 60
RPC_BUDGET = 210


def target(row):
    return (str(row['id']) == CONNECTION and str(row['owner_id']) == OWNER
            and row.get('telegram_user_id') == ACCOUNT_ID
            and row.get('expected_username') == ACCOUNT)


class LocalBackoff(AccountBackoff):
    pass


class Store:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = self.directory.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o077):
            raise DemandError('Unsafe demand directory')
        self.path = self.directory / 'state.json'
        self.candidates_path = self.directory / 'candidates.json'

    def get(self, name, default=None):
        path = self.directory / name
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return default
        with os.fdopen(fd, encoding='utf8') as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_mode & 0o077):
                raise DemandError('Unsafe demand file')
            return json.load(stream)

    def put(self, name, value):
        fd, tmp = tempfile.mkstemp(prefix='.demand-', dir=self.directory)
        try:
            with os.fdopen(fd, 'w', encoding='utf8') as stream:
                os.fchmod(stream.fileno(), 0o600)
                json.dump(value, stream, ensure_ascii=False, indent=2)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, self.directory / name)
            directory_fd = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)

    def read(self):
        return self.get('state.json', {'version': 1, 'groups': {}, 'candidates': {}})

    def write(self, record):
        self.put('state.json', record)
        self.put('candidates.json', list(record['candidates'].values()))

    def observation(self, mode, payload):
        self.put('last-' + mode + '.json', payload)


class AccountGate:
    """One persistent backoff shared by watch, delivery and media on this client."""
    def __init__(self, store):
        self.store = store
        self.latched = None

    def allowed(self):
        if self.latched is True or (isinstance(self.latched, datetime) and self.latched > datetime.now(UTC)):
            return False
        value = self.store.get('account-backoff.json', {})
        if value.get('manual_review'):
            return False
        until = value.get('blocked_until')
        return not until or datetime.fromisoformat(until) <= datetime.now(UTC)

    def check(self):
        if not self.allowed():
            raise LocalBackoff('Account backoff active')

    def record(self, exc):
        self.latched = (datetime.now(UTC) + timedelta(seconds=max(0, exc.seconds))
                        if isinstance(exc, errors.FloodWaitError) else True)
        old = self.store.get('account-backoff.json', {})
        record = {'account': ACCOUNT, 'account_id': ACCOUNT_ID,
                  'reason': type(exc).__name__, 'observed_at': datetime.now(UTC).isoformat()}
        if isinstance(exc, errors.FloodWaitError):
            until = datetime.now(UTC) + timedelta(seconds=max(0, exc.seconds))
            if old.get('blocked_until'):
                until = max(until, datetime.fromisoformat(old['blocked_until']))
            record['blocked_until'] = until.isoformat()
            record['manual_review'] = bool(old.get('manual_review'))
        else:
            record['manual_review'] = True
        self.store.put('account-backoff.json', record)


class AccountClient(TelegramClient):
    """The existing worker client, not another client using its authorization key."""
    account_gate = None

    async def __call__(self, request, *args, **kwargs):
        if self.account_gate:
            self.account_gate.check()
        try:
            return await super().__call__(request, *args, **kwargs)
        except (errors.FloodWaitError, errors.PeerFloodError) as exc:
            if self.account_gate:
                try:
                    self.account_gate.record(exc)
                except Exception:
                    # The in-process latch remains closed even on storage failure.
                    pass
            raise


def slot(now):
    """A scheduled start has a 15-minute window; never replay missed slots."""
    local = now.astimezone(MSK)
    if local.hour in (9, 14, 18) and local.minute < 15:
        return local.strftime('%Y-%m-%dT%H:00:00+03:00')
    return None


class PublicTransport:
    def __init__(self, watch, budget=RPC_BUDGET):
        self.watch = watch
        self.groups = {g['id']: g for g in watch.groups}
        self.aliases = {a.casefold() for g in watch.groups for a in g['aliases']}
        self.peers = set()
        self.rpc_count = 0
        self.budget = budget

    async def resolve_group(self, group):
        for alias in group['aliases']:
            try:
                result = await self(functions.contacts.ResolveUsernameRequest(alias))
            except (errors.UsernameInvalidError, errors.UsernameNotOccupiedError):
                continue
            return self.allow(group, alias, result), alias
        raise DemandError('Registered public aliases unavailable')

    def allow(self, group, alias, result):
        gid = group['id']
        if type(result.peer) is not types.PeerChannel or result.peer.channel_id != gid:
            raise DemandError('Public group identity changed')
        matches = [c for c in result.chats if type(c) is types.Channel and c.id == gid]
        if len(matches) != 1:
            raise DemandError('Public group missing')
        chat = matches[0]
        names = [chat.username] + [n.username for n in (chat.usernames or []) if n.active]
        if (not chat.megagroup or chat.broadcast or chat.min or chat.restricted
                or chat.gigagroup or not chat.access_hash
                or alias.casefold() not in {n.casefold() for n in names if n}):
            raise DemandError('Not an unrestricted public megagroup')
        self.peers.add((gid, chat.access_hash))
        return types.InputPeerChannel(gid, chat.access_hash)

    async def __call__(self, request):
        permitted = (type(request) is functions.contacts.ResolveUsernameRequest
                     and request.username.casefold() in self.aliases)
        if type(request) is functions.messages.GetHistoryRequest:
            peer = request.peer
            permitted = (type(peer) is types.InputPeerChannel
                         and (peer.channel_id, peer.access_hash) in self.peers
                         and 1 <= request.limit <= 100)
        if not permitted:
            raise DemandError('Watcher RPC forbidden')
        if self.rpc_count >= self.budget:
            raise BudgetExceeded('Watch RPC budget exhausted')
        # Waiting for the one-minute interval is outside the 20-second RPC timeout.
        await self.watch.wait_turn()
        await self.watch.check_scope()
        at = datetime.now(UTC).isoformat()
        self.rpc_count += 1
        progress = self.watch.store.get('current.json', {})
        progress.update(last_request_at=at, rpc_count=self.rpc_count,
                        last_method=type(request).__name__)
        times = progress.get('request_times', [])
        times.append(at)
        progress['request_times'] = times[-RPC_BUDGET:]
        self.watch.store.put('current.json', progress)
        self.watch.store.put('pace.json', {'last_request_at': at})
        self.watch.last_request_mono = time.monotonic()
        return await asyncio.wait_for(self.watch.client(request), timeout=20)


class DemandWatch:
    def __init__(self, worker, row, client, store=None):
        if not target(row):
            raise DemandError('Watcher account mismatch')
        self.worker, self.row, self.client = worker, row, client
        self.store = store or Store(worker.root / 'demand-watch')
        self.gate = getattr(client, 'account_gate', None) or AccountGate(self.store)
        self.groups = load_registry(Path(__file__).with_name('demand_registry.json'))
        self.deadline = None
        self.last_request_mono = None

    async def check_scope(self):
        self.gate.check()
        if self.worker.stopping.is_set():
            raise asyncio.CancelledError()
        if self.deadline is not None and time.monotonic() >= self.deadline:
            raise BudgetExceeded('Watch duration exhausted')
        async with await self.worker.db() as db:
            current = await self.worker.state(db, self.row)
            allowed = await rpc_allowed(db, self.row['id'])
        if (not current or not target(current) or not current['active']
                or current['generation'] != self.row['generation']
                or current['status'] != 'connected' or not allowed):
            raise LocalBackoff('Watcher connection changed')

    async def wait_turn(self):
        while True:
            await self.check_scope()
            pace = self.store.get('pace.json', {})
            previous = pace.get('last_request_at')
            remaining = PACE - (datetime.now(UTC) - datetime.fromisoformat(previous)).total_seconds() if previous else 0
            if self.last_request_mono is not None:
                remaining = max(remaining, PACE - (time.monotonic() - self.last_request_mono))
            if remaining <= 0:
                # Due delivery gets priority; scanning never holds a delivery lock.
                async with await self.worker.db() as db:
                    due = await (await db.execute("""SELECT 1 FROM cabinet_jobs j
                        JOIN cabinet_campaigns c ON c.id=j.campaign_id AND c.owner_id=j.owner_id
                        WHERE j.connection_id=%s AND c.paused=false
                          AND (j.status='sending' OR (j.status='queued' AND j.scheduled_at<=now()
                            AND (now() AT TIME ZONE 'Europe/Moscow')::time>=c.window_start
                            AND (now() AT TIME ZONE 'Europe/Moscow')::time<c.window_end)) LIMIT 1""",
                        (self.row['id'],))).fetchone()
                if not due:
                    return
            await asyncio.sleep(min(5, max(0.1, remaining)) if remaining > 0 else 2)

    async def once(self, request):
        # Source order rotates by oldest attempt, preserving every pending window.
        data = self.store.read()
        groups = sorted(self.groups, key=lambda g: data['groups'].get(str(g['id']), {}).get('attempted_at', ''))
        mode = request.get('mode', 'scan')
        if mode not in ('scan', 'inspect'):
            raise DemandError('Invalid watch mode')
        count = request.get('groups', len(groups))
        if type(count) is not int or not 1 <= count <= len(groups):
            raise DemandError('Invalid watch group count')
        groups = groups[:count]
        transport = PublicTransport(self)
        started = datetime.now(UTC).isoformat()
        self.store.put('current.json', {'status': 'running', 'request_id': request['id'],
                       'started_at': started, 'account': ACCOUNT, 'account_id': ACCOUNT_ID,
                       'pace_seconds': PACE, 'rpc_budget': RPC_BUDGET, 'rpc_count': 0,
                       'selected_groups': len(groups), 'request_times': []})
        self.deadline = time.monotonic() + 3.75 * 3600
        try:
            result = await scan(transport, self.store, groups, mode=mode, max_pages=10,
                                rpc_budget=RPC_BUDGET)
            result.update(self_username=ACCOUNT, self_id=ACCOUNT_ID,
                          identity_verified=True, registry_groups=len(self.groups),
                          rpc_count=transport.rpc_count, pace_seconds=PACE,
                          request_id=request['id'], started_at=started,
                          finished_at=datetime.now(UTC).isoformat())
            result['all_registry_covered'] = result['all_selected_covered'] and len(groups) == len(self.groups)
            self.store.observation(mode, result)
            data = self.store.read()
            for item in result['groups']:
                if item['status'] != 'not_attempted':
                    data['groups'].setdefault(str(item['group_id']), {})['attempted_at'] = started
            self.store.write(data)
            progress = self.store.get('current.json')
            progress.update(status='finished', finished_at=result['finished_at'],
                            coverage=result['coverage'], account_aborted=result['account_aborted'])
            self.store.put('current.json', progress)
        except BaseException as exc:
            progress = self.store.get('current.json', {})
            progress.update(status='interrupted' if isinstance(exc, asyncio.CancelledError) else 'failed',
                            error=type(exc).__name__, finished_at=datetime.now(UTC).isoformat())
            self.store.put('current.json', progress)
            raise
        finally:
            self.deadline = None

    async def run(self):
        while not self.worker.stopping.is_set():
            try:
                config = self.store.get('config.json', {})
                if config != {'enabled': True, 'account': ACCOUNT, 'account_id': ACCOUNT_ID,
                              'connection_id': CONNECTION, 'pace_seconds': PACE}:
                    await asyncio.sleep(5)
                    continue
                await self.check_scope()
                command = self.store.get('request.json')
                ledger = self.store.get('schedule.json', {})
                current_slot = slot(datetime.now(UTC))
                if command and command.get('id') != ledger.get('request_id'):
                    ledger['request_id'] = command['id']
                    self.store.put('schedule.json', ledger)
                    await self.once(command)
                elif current_slot and current_slot != ledger.get('slot'):
                    ledger['slot'] = current_slot
                    self.store.put('schedule.json', ledger)
                    await self.once({'id': current_slot, 'mode': 'scan'})
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.store.put('watch-error.json', {'error': type(exc).__name__,
                               'at': datetime.now(UTC).isoformat()})
            await asyncio.sleep(5)
