import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {createCabinetStore} from '../src/cabinet/store.js';

const connectionString=process.env.CABINET_TEST_DATABASE_URL;
test('ordinary future public-context launch retains evidence, daily capacity and approval safeguards', {skip:!connectionString}, async t=>{
 const url=new URL(connectionString);
 assert.ok(['localhost','127.0.0.1'].includes(url.hostname)&&/^\/cabinet_test(?:_[a-z0-9]+)?$/.test(url.pathname));
 const pool=new pg.Pool({connectionString}),query=pool.query.bind(pool);
 const withClient=async fn=>{const db=await pool.connect();try{return await fn(db);}finally{db.release();}};
 const clock=new Date('2030-12-02T06:00:00Z'); // Monday, deliberately future to isolate the legacy wall-clock plan TTL.
 const store=createCabinetStore({query,withClient,sendEnabled:true,now:()=>clock});
 const owned=[];
 const rid=()=>String(BigInt('0x'+randomUUID().replaceAll('-','').slice(0,15))|1n);
 const evidence=JSON.stringify({date:'2030-11-22',quote:'I bought my car in Moscow.',source_url:'https://t.me/carclub/123'});
 async function fixture(count=1,occupied=0){
  const owner_id=randomUUID(),connection_id=randomUUID(),campaign_id=randomUUID();owned.push(owner_id);
  await query('INSERT INTO cabinet_accounts(id,login,display_name) VALUES($1,$2,$2)',[owner_id,'future-'+owner_id]);
  const sid=randomUUID();
  await query("INSERT INTO cabinet_sessions(token_hash,owner_id,csrf,expires_at) VALUES($1,$2,'test',now()+interval '1 hour')",[sid,owner_id]);
  const p={kind:'owner',owner_id,actor_key:'session:'+sid};
  await query("INSERT INTO cabinet_connections(id,owner_id,label,expected_username,username,telegram_user_id,status,generation,heartbeat_at) VALUES($1,$2,'sender','future_sender','future_sender',abs(hashtext($2::uuid::text))::bigint+40000000000,'connected',7,$3)",[connection_id,owner_id,clock]);
  await query("INSERT INTO cabinet_campaigns(id,owner_id,connection_id,name,daily_limit,window_start,window_end,paused) VALUES($1,$2,$3,'future',20,'12:02','15:55',false)",[campaign_id,owner_id,connection_id]);
  const drafts=[];
  for(let n=0;n<count;n++)drafts.push(await store.saveDraft(p,campaign_id,{address:'https://t.me/future_'+n,recipient_id:String(9900000+n),body:'Saw your car message. Could wrapping be useful?',source_url:'https://t.me/carclub/123',permission_kind:'public_context',permission_evidence:evidence}));
  for(let n=0;n<occupied;n++){
   const d=await store.saveDraft(p,campaign_id,{address:'https://t.me/occupied_'+n,recipient_id:String(8800000+n),body:'Already approved today',permission_kind:'request',permission_evidence:'Actual request'});
   await query("INSERT INTO cabinet_jobs(owner_id,draft_id,campaign_id,connection_id,address,recipient_id,body,random_id,scheduled_at,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued')",[owner_id,d.id,campaign_id,connection_id,d.address,d.recipient_id,d.body,rid(),new Date(new Date('2030-12-02T09:02:00Z').getTime()+n*240000)]);
  }
  return {owner_id,connection_id,campaign_id,p,drafts};
 }
 // A real database is the external boundary: do not mock scheduling or snapshots.
 const jobs=async f=>(await query('SELECT * FROM cabinet_jobs WHERE owner_id=$1 ORDER BY scheduled_at,id',[f.owner_id])).rows;
 const prepare=f=>store.prepare(f.p,f.campaign_id,{draft_ids:f.drafts.map(d=>d.id)});
 const execute=(f,plan,p=f.p)=>store.execute(p,{confirmation_token:plan.confirmation_token,confirm:true,kind:'launch'});
 async function sibling(f,{stopped=false,status=null,foreignOwner=false}={}){
  const other=foreignOwner?await fixture():f;
  const connection_id=randomUUID(),campaign_id=randomUUID();
  await query("INSERT INTO cabinet_connections(id,owner_id,label,expected_username,status) VALUES($1,$2,'other','other_sender','pending_qr')",[connection_id,other.owner_id]);
  await query("INSERT INTO cabinet_campaigns(id,owner_id,connection_id,name) VALUES($1,$2,$3,'sibling')",[campaign_id,other.owner_id,connection_id]);
  const d=await store.saveDraft(other.p,campaign_id,{address:f.drafts[0].address,recipient_id:f.drafts[0].recipient_id,body:'Other profile history',permission_kind:'consent',permission_evidence:'Actual permission'});
  if(stopped)await query('UPDATE cabinet_drafts SET stopped=true WHERE id=$1',[d.id]);
  if(status)await query('INSERT INTO cabinet_jobs(owner_id,draft_id,campaign_id,connection_id,address,recipient_id,body,random_id,scheduled_at,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[other.owner_id,d.id,campaign_id,connection_id,d.address,d.recipient_id,d.body,rid(),new Date(clock.getTime()-86400000),status]);
 }
 try{
  await t.test('forty future messages start after the occupied twenty and leave settings and today jobs intact',async()=>{
   const f=await fixture(40,20),before=await jobs(f),plan=await prepare(f);
   assert.equal(plan.requires_confirmation,true);assert.equal(plan.preview.items.length,40);
   assert.equal((await jobs(f)).length,20,'prepare must not enqueue');
   assert.equal(plan.preview.sender,'future_sender');
   assert.equal(plan.preview.items[0].scheduled_at,'2030-12-03T09:02:00.000Z');
   assert.equal(plan.preview.items[20].scheduled_at,'2030-12-04T09:02:00.000Z');
   assert.equal(plan.preview.items.filter(i=>i.scheduled_at.startsWith('2030-12-03')).length,20);
   assert.equal(plan.preview.items.filter(i=>i.scheduled_at.startsWith('2030-12-04')).length,20);
   for(const [n,i] of plan.preview.items.entries()){
    assert.equal(i.body,f.drafts[n].body);assert.equal(i.recipient_id,f.drafts[n].recipient_id);
    assert.equal(i.permission_kind,'public_context');assert.equal(i.permission_evidence,evidence);assert.equal(i.source_url,'https://t.me/carclub/123');
    const at=i.scheduled_at.slice(11,19);assert.ok(at>='09:02:00'&&at<'12:55:00');
   }
   await assert.rejects(store.execute(f.p,{confirmation_token:plan.confirmation_token,confirm:false,kind:'launch'}),/confirmation_required/);
   assert.deepEqual(await execute(f,plan),{ok:true,kind:'launch',count:40});
   const after=await jobs(f);assert.equal(after.length,60);
   assert.deepEqual(after.slice(0,20),before);
   assert.ok(after.slice(20).every(j=>j.one_off_day===null),'future jobs use the ordinary delivery path');
   assert.deepEqual((await query('SELECT daily_limit,window_start,window_end FROM cabinet_campaigns WHERE id=$1',[f.campaign_id])).rows[0],{daily_limit:20,window_start:'12:02:00',window_end:'15:55:00'});
   await assert.rejects(execute(f,plan),/confirmation_invalid/);
  });
  await t.test('invalid legacy evidence cannot enter a future plan',async()=>{
   for(const bad of [JSON.stringify({date:'2030-12-03',quote:'A car in Moscow',source_url:'https://t.me/carclub/123'}),JSON.stringify({date:'2030-02-30',quote:'A car in Moscow',source_url:'https://t.me/carclub/123'}),JSON.stringify({date:'2030-11-22',quote:'A car in Moscow',source_url:'https://t.me/carclub/123',unreviewed:true})]){
    const f=await fixture();await query('UPDATE cabinet_drafts SET permission_evidence=$2 WHERE id=$1',[f.drafts[0].id,bad]);
    await assert.rejects(prepare(f),/public_context_evidence_required/);assert.equal((await jobs(f)).length,0);
   }
  });
  await t.test('public context requires cabinet-wide send and draft authority',async()=>{
   const f=await fixture();
   for(const token of [{scopes:['outreach:send'],all_campaigns:true},{scopes:['outreach:send','outreach:draft'],all_campaigns:false}]){
    const saved=await store.tokenCreate(f.p,{name:'restricted',scopes:token.scopes,campaign_ids:token.all_campaigns?[]:[f.campaign_id],campaign_access:token.all_campaigns?'all':'selected'});
    const p=await store.authenticate({headers:{authorization:'Bearer '+saved.token}});
    await assert.rejects(store.prepare(p,f.campaign_id,{draft_ids:[f.drafts[0].id]}),/scope_denied|public_context_requires_all_campaigns/);
   }
   const saved=await store.tokenCreate(f.p,{name:'allowed',scopes:['outreach:send','outreach:draft'],campaign_ids:[],campaign_access:'all'});
   const p=await store.authenticate({headers:{authorization:'Bearer '+saved.token}});
   const plan=await store.prepare(p,f.campaign_id,{draft_ids:[f.drafts[0].id]});
   await assert.rejects(execute(f,plan,{...p,scopes:['outreach:send']}),/scope_denied/);
   await execute(f,plan,p);
  });
  await t.test('own other-profile stops and recent delivery exclude recipients, other owners do not',async()=>{
   for(const options of [{stopped:true},{status:'sent'},{status:'queued'},{status:'sending'},{status:'uncertain'}]){
    const f=await fixture();await sibling(f,options);await assert.rejects(prepare(f),/draft_not_eligible/);
   }
   const f=await fixture();await sibling(f,{stopped:true,status:'sent',foreignOwner:true});assert.ok((await prepare(f)).confirmation_token);
  });
  await t.test('new cross-profile stop or history and changed evidence invalidate approval without partial jobs',async()=>{
   for(const change of ['stop','history','evidence','generation']){
    const f=await fixture(2),plan=await prepare(f);
    if(change==='stop')await sibling(f,{stopped:true});
    if(change==='history')await sibling(f,{status:'sent'});
    if(change==='evidence')await query('UPDATE cabinet_drafts SET permission_evidence=$2 WHERE id=$1',[f.drafts[0].id,JSON.stringify({date:'2030-11-21',quote:'Changed exact public quotation.',source_url:'https://t.me/carclub/123'})]);
    if(change==='generation')await query('UPDATE cabinet_connections SET generation=generation+1 WHERE id=$1',[f.connection_id]);
    await assert.rejects(execute(f,plan),/plan_changed/);
    assert.equal((await jobs(f)).filter(j=>j.connection_id===f.connection_id).length,0);
   }
  });
 }finally{
  for(const table of ['cabinet_audit','cabinet_plans','cabinet_messages','cabinet_jobs','cabinet_drafts','cabinet_api_tokens','cabinet_campaigns','cabinet_connections','cabinet_sessions'])await query('DELETE FROM '+table+' WHERE owner_id=ANY($1::uuid[])',[owned]);
  await query('DELETE FROM cabinet_accounts WHERE id=ANY($1::uuid[])',[owned]);
  await pool.end();
 }
});
