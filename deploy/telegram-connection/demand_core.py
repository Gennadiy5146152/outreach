"""Pinned public-group scan core; no sessions, login, send or network transport."""
import asyncio
import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from telethon import errors, functions, types

REGISTRY_SCOPE_SHA256 = 'ec6e9980527f8a8edd0a685280f8f4f0a6fff7a9cf55593a1f05a503e6902c41'
USERNAME = re.compile(r'[A-Za-z][A-Za-z0-9_]{3,31}')
WRAP = re.compile(r'окле|обкле|пл[её]нк|антихром|перекле|бронепл|защит\w*\s+(?:\w+\s+){0,3}кузов|затян|заката(?:ть|л|й)|\bppf\b|сатин', re.I)
MOSCOW = re.compile(r'москв|\bмск\b|подмосков|\bмо\b|мкад', re.I)


class DemandError(Exception):
    pass

class BudgetExceeded(DemandError):
    pass


class AccountBackoff(DemandError):
    pass

def load_registry(path):
    raw = json.loads(Path(path).read_text(encoding='utf8'))
    groups = raw['groups']
    if not isinstance(groups, list) or not groups:
        raise DemandError('Registry must contain public groups.')
    ids, aliases = set(), set()
    cleaned = []
    for item in groups:
        gid = item['id']
        names = list(dict.fromkeys([item['username'], *item.get('aliases', [])]))
        if type(gid) is not int or gid <= 0 or gid in ids:
            raise DemandError('Registry group IDs must be unique positive integers.')
        if not names or any(not isinstance(n, str) or not USERNAME.fullmatch(n) for n in names):
            raise DemandError('Invalid registry public username.')
        folded = {n.casefold() for n in names}
        if aliases & folded:
            raise DemandError('Registry alias belongs to more than one group.')
        ids.add(gid); aliases.update(folded)
        cleaned.append({**item, 'aliases': names})
    scope = sorted((g['id'], sorted({n.casefold() for n in g['aliases']})) for g in cleaned)
    digest = hashlib.sha256(json.dumps(scope, separators=(',', ':')).encode()).hexdigest()
    if digest != REGISTRY_SCOPE_SHA256:
        raise DemandError('Registry scope differs from the reviewed authorized groups; review required.')
    return cleaned

def candidate(group, username, message, users, now):
    text = getattr(message, 'message', None)
    if not text or not WRAP.search(text):
        return None
    sender = getattr(message, 'from_id', None)
    author_id = sender.user_id if type(sender) is types.PeerUser else None
    found = [u for u in users if type(u) is types.User and u.id == author_id and not u.bot and not u.deleted]
    user = found[0] if len(found) == 1 else None
    name = user.username if user and user.username and USERNAME.fullmatch(user.username) else None
    return {'key': f"{group['id']}:{message.id}", 'group_id': group['id'], 'group_title': group['title'],
            'group_username': username, 'message_id': message.id, 'date': message.date.isoformat(),
            'url': f'https://t.me/{username}/{message.id}', 'text': text,
            'author_id': author_id, 'author': {'id': author_id, 'username': name,
                'first_name': user.first_name if user else None, 'last_name': user.last_name if user else None,
                'min': bool(user.min) if user else None, 'source': 'same_public_history_result'},
            'moscow_keyword_signal': bool(MOSCOW.search(text)), 'qualified': False,
            'status': 'needs_review' if name else 'needs_identity',
            'filter': 'high_recall_wrap_keyword_only', 'observed_at': now.isoformat()}

def history_request(peer, *, offset=0, upper=0, limit=100):
    return functions.messages.GetHistoryRequest(peer=peer, offset_id=offset, offset_date=None,
        add_offset=0, limit=limit, max_id=upper+1 if upper else 0, min_id=0, hash=0)

async def scan(client, store, groups, *, mode='scan', now=None, max_pages=30, rpc_budget=400):
    now = now or datetime.now(timezone.utc)
    data = store.read()
    rows = []
    calls, added, aborted = 0, 0, False
    async def bounded(request):
        nonlocal calls
        if calls >= rpc_budget:
            raise BudgetExceeded('Scan RPC budget exhausted.')
        calls += 1
        return await client(request)
    for group in groups:
        row = {'group_id': group['id'], 'username': group['username'], 'status': 'not_attempted', 'pages': 0, 'messages': 0}
        rows.append(row)
        if aborted or calls >= rpc_budget:
            continue
        row['status'] = 'partial'
        try:
            calls += 1  # Reserve at least one resolution RPC; client also bounds every actual alias RPC.
            peer, username = await client.resolve_group(group)
            row['verified_username'] = username
            row['verified_group_id'] = peer.channel_id
            if mode in ('inspect', 'probe'):
                page = await bounded(history_request(peer, limit=1))
                row.update(status='verified', pages=1, messages=len(page.messages))
                if page.messages:
                    row['latest_message_id'] = page.messages[0].id
                continue
            saved = data['groups'].setdefault(str(group['id']), {})
            continued = bool(saved.get('pending'))
            if not saved.get('pending'):
                saved['pending'] = {'offset_id': 0, 'upper_id': 0, 'upper_date': None,
                    'cutoff': saved.get('watermark_date', (now-timedelta(hours=24)).isoformat()),
                    'start_id': saved.get('watermark_id', 0)}
                store.write(data)  # Keep the initial cutoff stable across capped/failed runs.
            pending = saved['pending']
            cutoff = datetime.fromisoformat(pending['cutoff'])
            complete = False
            for _ in range(max_pages):
                page = await bounded(history_request(peer, offset=pending['offset_id'], upper=pending['upper_id']))
                messages = page.messages
                row['pages'] += 1; row['messages'] += len(messages)
                if len(messages) > 100:
                    raise DemandError('History page exceeds requested bound.')
                # Refuse malformed pages before moving any cursor.
                ids = [m.id for m in messages]
                if (any(type(i) is not int or i <= 0 for i in ids) or ids != sorted(set(ids), reverse=True)
                        or (ids and pending['offset_id'] and ids[0] >= pending['offset_id'])
                        or (ids and pending['upper_id'] and ids[0] > pending['upper_id'])):
                    raise DemandError('History pagination did not move backwards within frozen bounds.')
                if any(type(getattr(m, 'peer_id', None)) is not types.PeerChannel
                       or m.peer_id.channel_id != group['id']
                       or not isinstance(getattr(m, 'date', None), datetime)
                       or m.date.tzinfo is None for m in messages):
                    raise DemandError('History message must belong to the exact public group and have an aware date.')
                if messages and not pending['upper_id']:
                    pending['upper_id'] = messages[0].id
                    pending['upper_date'] = messages[0].date.isoformat()
                for message in messages:
                    if message.id <= pending['start_id'] or message.date < cutoff:
                        complete = True
                        break
                    record = candidate(group, username, message, page.users, now)
                    if record and record['key'] not in data['candidates']:
                        data['candidates'][record['key']] = record
                        added += 1
                if len(messages) < 100:
                    complete = True
                if messages:
                    pending['offset_id'] = messages[-1].id
                if complete:
                    saved['watermark_id'] = max(saved.get('watermark_id', 0), pending['upper_id'])
                    saved['watermark_date'] = pending['upper_date'] or pending['cutoff']
                    saved['completed_at'] = now.isoformat()
                    del saved['pending']
                store.write(data)
                if complete:
                    row['status'] = 'partial' if continued else 'complete'
                    if continued:
                        row['reason'] = 'prior_window_completed; rerun_to_check_newer_messages'
                    break
            if not complete:
                row['reason'] = 'page_cap; saved continuation, completed watermark unchanged'
        except (errors.FloodWaitError, errors.PeerFloodError, AccountBackoff) as exc:
            row['reason'] = type(exc).__name__
            row['flood_wait_seconds'] = getattr(exc, 'seconds', None)
            row['backoff_persistence'] = getattr(exc, 'backoff_persistence', 'client_managed')
            aborted = True
        except BudgetExceeded:
            row['reason'] = 'rpc_budget'
            aborted = True
        except Exception as exc:
            # Exception strings can contain remote text; only expose their type.
            row['reason'] = type(exc).__name__
    for row in rows:
        saved = data['groups'].get(str(row['group_id']), {})
        row['watermark_id'] = saved.get('watermark_id')
        row['watermark_date'] = saved.get('watermark_date')
        row['pending'] = saved.get('pending')
    coverage = {status: sum(r['status'] == status for r in rows)
                for status in ('complete', 'verified', 'partial', 'not_attempted')}
    payload = {'mode': mode, 'observed_at': now.isoformat(), 'selected_groups': len(groups),
        'coverage': coverage, 'all_selected_covered': coverage['complete' if mode == 'scan' else 'verified'] == len(groups),
        'new_candidates': added, 'retained_candidates': len(data['candidates']),
        'rpc_budget': rpc_budget, 'operation_count': calls, 'account_aborted': aborted, 'groups': rows,
        'paths': {'checkpoint': str(store.path), 'candidates': str(store.candidates_path)},
        'candidate_warning': 'Raw keyword matches only; review actual request, Moscow, service fit and identity before any outreach.'}
    payload['paths']['summary'] = str(store.directory / f'last-{mode}.json')
    store.observation(mode, payload)
    return payload
