#!/usr/bin/env python3
"""Operate the pinned server watcher; never read/copy a Telegram session."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile

DESTINATION = Path.home() / '.config/outreach-artem/demand-watch-artem'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['status', 'sync', 'request-inspect', 'request-scan'])
    args = parser.parse_args()
    script = '''import json,uuid,asyncio,sys
sys.path.insert(0,'/app')
from pathlib import Path
from cabinet_demand import Store,AccountGate,ACCOUNT,ACCOUNT_ID,CONNECTION,OWNER,PACE
from cabinet_worker import CabinetWorker
from cabinet_media import rpc_allowed
store=Store(Path('/var/lib/cabinet-telegram/demand-watch'))
async def state():
 worker=CabinetWorker()
 async with await worker.db() as db:
  row=await (await db.execute("SELECT id,status,expected_username,telegram_user_id FROM cabinet_connections WHERE id=%s AND owner_id=%s",(CONNECTION,OWNER))).fetchone()
  if row: row['rpc_allowed']=await rpc_allowed(db,CONNECTION)
 return row
row=asyncio.run(state())
config=store.get('config.json',{})
current=store.get('current.json',{})
out={'account':ACCOUNT,'account_id':ACCOUNT_ID,'connection_status':row['status'] if row else 'missing','enabled':config.get('enabled') is True,'pace_seconds':PACE,'account_backoff':store.get('account-backoff.json',{}),'available':bool(row and row['status']=='connected' and row['telegram_user_id']==ACCOUNT_ID and row['rpc_allowed'] and AccountGate(store).allowed()),'current':current,'network_accessed':False,'telegram_rpc':False}
'''
    if args.action.startswith('request-'):
        mode = 'inspect' if args.action == 'request-inspect' else 'scan'
        script += "\nif not out['available'] or not out['enabled']: raise RuntimeError('Watcher unavailable')\n"
        script += "if current.get('status')!='running':\n"
        script += " command={'id':str(uuid.uuid4()),'mode':" + repr(mode) + "}\n"
        if mode == 'inspect':
            script += " command['groups']=1\n"
        script += " store.put('request.json',command)\n out['requested']=command\n"
    if args.action == 'sync':
        script += "\nout['files']={name:store.get(name) for name in ['state.json','candidates.json','current.json','last-scan.json','last-inspect.json','watch-error.json','account-backoff.json']}\n"
    script += "\nprint(json.dumps(out,default=str,ensure_ascii=False))\n"
    result = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8',
                             'root@213.171.10.147',
                             'docker exec -i outreach-desk-cabinet-telegram-1 python -'],
                            input=script, text=True, capture_output=True, timeout=40)
    if result.returncode:
        print(json.dumps({'ok': False, 'error': 'server_watcher_unavailable', 'exit_code': result.returncode}))
        return 1
    data = json.loads(result.stdout)
    if args.action == 'sync':
        DESTINATION.mkdir(mode=0o700, parents=True, exist_ok=True)
        DESTINATION.chmod(0o700)
        for name, value in data.pop('files').items():
            if value is None:
                continue
            fd, path = tempfile.mkstemp(prefix='.sync-', dir=DESTINATION)
            try:
                with os.fdopen(fd, 'w', encoding='utf8') as stream:
                    os.fchmod(stream.fileno(), 0o600)
                    json.dump(value, stream, ensure_ascii=False, indent=2)
                os.replace(path, DESTINATION / name)
            finally:
                if os.path.exists(path):
                    os.unlink(path)
        data['local_directory'] = str(DESTINATION)
    print(json.dumps(data, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
