import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import express from 'express';
import {createCabinet} from '../src/cabinet/router.js';
import {digest} from '../src/cabinet/security.js';
import {createCabinetStore} from '../src/cabinet/store.js';

const url=process.env.CABINET_TEST_DATABASE_URL;
test('follow-up capability requires read, draft, send and owner-wide access before database access',async()=>{
 const no=async()=>{throw Error('unexpected database access')};const s=createCabinetStore({query:no,withClient:no});
 for(const scopes of [['outreach:read','outreach:send'],['outreach:draft','outreach:send'],['outreach:read','outreach:draft']]){
  await assert.rejects(async()=>s.prepareFollowup({kind:'token',scopes,all_campaigns:true},randomUUID(),{items:[]}),/scope_denied/);
 }
});
test('reviewed follow-up is exact, owner scoped, single use, fresh and preserves original drafts',{skip:!url},async t=>{
 assert.ok(['localhost','127.0.0.1'].includes(new URL(url).hostname));
 const pool=new pg.Pool({connectionString:url});const query=pool.query.bind(pool);
 const withClient=async fn=>{let c=await pool.connect();try{return await fn(c)}finally{c.release()}};
 const owners=[];const now=new Date();const s=createCabinetStore({query,withClient,now:()=>now,sendEnabled:true});
 async function fixture(){
  const owner=randomUUID(),conn=randomUUID(),camp=randomUUID(),job=randomUUID(),draft=randomUUID();
  const session=randomUUID();
  const uid=String(BigInt('0x'+randomUUID().replaceAll('-','').slice(0,10)));const p={kind:'owner',owner_id:owner,actor_key:'session:'+session};
  await query("INSERT INTO cabinet_accounts(id,login,display_name) VALUES($1,$2,'test')",[owner,'follow-'+owner]);
  owners.push(owner);
  await query("INSERT INTO cabinet_sessions(token_hash,owner_id,csrf,expires_at) VALUES($1,$2,'test',now()+interval '1 hour')",[session,owner]);
  await query("INSERT INTO cabinet_connections(id,owner_id,label,expected_username,username,telegram_user_id,status,generation,heartbeat_at) VALUES($1,$2,'test','follow_sender','follow_sender',$3,'connected',1,$4)",[conn,owner,uid,now]);
  await query("INSERT INTO cabinet_campaigns(id,owner_id,connection_id,name,daily_limit,window_start,window_end,paused) VALUES($1,$2,$3,'follow',20,'00:00','23:59',false)",[camp,owner,conn]);
  const rid=String(BigInt(uid)+1n);
  await query("INSERT INTO cabinet_drafts(id,owner_id,campaign_id,address,recipient_id,body,permission_kind,permission_evidence) VALUES($1,$2,$3,'https://t.me/example_client',$4,'Original cold text','consent','Asked for a quote')",[draft,owner,camp,rid]);
  await query("INSERT INTO cabinet_jobs(id,owner_id,draft_id,campaign_id,connection_id,address,recipient_id,body,random_id,scheduled_at,attempted_at,completed_at,telegram_message_id,status) VALUES($1,$2,$3,$4,$5,'https://t.me/example_client',$6,'Original cold text',$7,now()-interval '3 days',now()-interval '3 days',now()-interval '3 days',100,'sent')",[job,owner,draft,camp,conn,rid,String(BigInt(uid)+2n)]);
  for(const [mid,dir,body]of [[100,'outbound','Original cold text'],[101,'inbound','Please send a quote'],[102,'outbound','Our quote']])await query("INSERT INTO cabinet_messages(owner_id,job_id,connection_id,recipient_id,telegram_message_id,direction,body,sent_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()-interval '2 days'+$5::bigint*interval '1 second')",[owner,job,conn,rid,mid,dir,body]);
  const row=(await s.conversationReviews(p,camp,{pending_only:false})).items[0];
  await query("INSERT INTO cabinet_conversation_outcomes(owner_id,campaign_id,recipient_id,status,reason,evidence_message_ids,snapshot,review_source,actor_key) VALUES($1,$2,$3,'interested','Asked for a quote',ARRAY[101::bigint],$4,'agent','test')",[owner,camp,rid,row.snapshot]);
  return{p,owner,conn,camp,job,draft,rid,snapshot:row.snapshot,input:{items:[{job_id:job,expected_snapshot:row.snapshot,body:'Добрый день!\n\nУдалось посмотреть расчёт?'}]}};
 }
 const prepare=f=>s.prepareFollowup(f.p,f.camp,f.input),execute=(f,plan)=>s.executeFollowup(f.p,{confirmation_token:plan.confirmation_token,confirm:true});
 try{
 await t.test('prepare is inert and execute creates a follow-up with exact copy, guarded baseline and unchanged original',async()=>{
  const f=await fixture();const before=(await query('SELECT * FROM cabinet_drafts WHERE id=$1',[f.draft])).rows[0];const plan=await prepare(f);
  assert.equal(plan.requires_confirmation,true);assert.equal(plan.preview.kind,'followup_launch');assert.equal(plan.preview.items[0].body,f.input.items[0].body);
  assert.equal((await query('SELECT count(*) FROM cabinet_jobs WHERE owner_id=$1',[f.owner])).rows[0].count,'1');
  assert.equal((await execute(f,plan)).count,1);const j=(await query("SELECT * FROM cabinet_jobs WHERE owner_id=$1 AND status='queued'",[f.owner])).rows[0];
  assert.equal(j.followup_anchor_job_id,f.job);assert.equal(j.followup_snapshot,f.snapshot);assert.equal(String(j.followup_inbound_message_id),'101');assert.equal(j.body,f.input.items[0].body);
  assert.deepEqual((await query('SELECT * FROM cabinet_drafts WHERE id=$1',[f.draft])).rows[0],before);
  await assert.rejects(execute(f,plan),/confirmation_invalid/);await assert.rejects(prepare(f),/followup_not_eligible/);
  await assert.rejects(s.prepareQueueEdit(f.p,f.camp,{items:[{job_id:j.id,body:'new'}]}),/queue_edit_not_eligible/);
 });
 await t.test('a new inbound or outbound after preview invalidates approval',async()=>{
  for(const direction of ['inbound','outbound']){const f=await fixture();const plan=await prepare(f);await query("INSERT INTO cabinet_messages(owner_id,job_id,connection_id,recipient_id,telegram_message_id,direction,body,sent_at) VALUES($1,$2,$3,$4,103,$5,'New activity',now())",[f.owner,f.job,f.conn,f.rid,direction]);await assert.rejects(execute(f,plan),/plan_changed/);}
 });
 await t.test('unreviewed, wrong snapshot, negative, deferred, stopped and already reminded conversations reject',async()=>{
  for(const status of ['declined','later','needs_review','booked','not_target']){const f=await fixture();await query('UPDATE cabinet_conversation_outcomes SET status=$2 WHERE owner_id=$1',[f.owner,status]);await assert.rejects(prepare(f),/followup_not_eligible/);}
  const f=await fixture();f.input.items[0].expected_snapshot='0'.repeat(32);await assert.rejects(prepare(f),/followup_not_eligible/);
  const paused=await fixture();await query('UPDATE cabinet_campaigns SET paused=true WHERE id=$1',[paused.camp]);await assert.rejects(prepare(paused),/followup_campaign_paused/);
  const stop=await fixture();await query('UPDATE cabinet_drafts SET stopped=true WHERE id=$1',[stop.draft]);await assert.rejects(prepare(stop),/followup_not_eligible/);
 });
 await t.test('reviewed priority reuses exact future cold slots and previews all displaced messages',async()=>{
  const f=await fixture();const otherRid=String(BigInt(f.rid)+50n),otherDraft=randomUUID(),otherJob=randomUUID();
  const slot=new Date(now.getTime()+600000).toISOString();
  await query("INSERT INTO cabinet_drafts(id,owner_id,campaign_id,address,recipient_id,body,permission_kind,permission_evidence) VALUES($1,$2,$3,'https://t.me/cold_client',$4,'Cold text','consent','Fixture consent')",[otherDraft,f.owner,f.camp,otherRid]);
  await query("INSERT INTO cabinet_jobs(id,owner_id,draft_id,campaign_id,connection_id,address,recipient_id,body,random_id,scheduled_at) VALUES($1,$2,$3,$4,$5,'https://t.me/cold_client',$6,'Cold text',$7,$8)",[otherJob,f.owner,otherDraft,f.camp,f.conn,otherRid,String(BigInt(otherRid)+1n),slot]);
  const localDay=d=>new Date(new Date(d).getTime()+10800000).toISOString().slice(0,10);
  if(localDay(slot)!==localDay(now)){await assert.rejects(s.prepareFollowup(f.p,f.camp,{...f.input,prioritize_today:true}),/followup_priority_capacity/);return;}
  const plan=await s.prepareFollowup(f.p,f.camp,{...f.input,prioritize_today:true});
  assert.equal(plan.preview.items[0].scheduled_at,slot);assert.equal(plan.preview.rescheduled.length,1);
  assert.equal(plan.preview.rescheduled[0].job_id,otherJob);assert.equal(plan.preview.rescheduled[0].body,'Cold text');
  assert.equal(plan.preview.rescheduled[0].old_scheduled_at,slot);
  assert.equal(new Date((await query('SELECT scheduled_at FROM cabinet_jobs WHERE id=$1',[otherJob])).rows[0].scheduled_at).toISOString(),slot);
  await execute(f,plan);
  assert.equal(new Date((await query('SELECT scheduled_at FROM cabinet_jobs WHERE id=$1',[otherJob])).rows[0].scheduled_at).toISOString(),plan.preview.rescheduled[0].scheduled_at);
  assert.equal((await query("SELECT body FROM cabinet_jobs WHERE id=$1",[otherJob])).rows[0].body,'Cold text');
 });
 await t.test('HTTP uses the authenticated principal for prepare and execute',async()=>{
  const f=await fixture(),raw='ocp_'+randomUUID();
  await query("INSERT INTO cabinet_api_tokens(owner_id,name,token_hash,display_prefix,scopes,campaign_ids,all_campaigns,expires_at) VALUES($1,'http',$2,'http',ARRAY['outreach:read','outreach:draft','outreach:send'],ARRAY[]::uuid[],true,now()+interval '1 hour')",[f.owner,digest(raw)]);
  const app=express();app.use(express.json());app.use('/api/cabinet',createCabinet({query,withClient,env:{nodeEnv:'development',cabinetTelegramSendEnabled:true}}).router);
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const request=async(path,body)=>{const r=await fetch(`http://127.0.0.1:${server.address().port}/api/cabinet${path}`,{method:'POST',headers:{Authorization:'Bearer '+raw,'Content-Type':'application/json'},body:JSON.stringify(body)});return{status:r.status,data:await r.json()}};
  try{
   const plan=await request(`/campaigns/${f.camp}/followup/prepare`,f.input);assert.equal(plan.status,200,JSON.stringify(plan.data));
   const denied=await request('/followup/execute',{confirmation_token:plan.data.confirmation_token,confirm:false});assert.equal(denied.status,400);
   const sent=await request('/followup/execute',{confirmation_token:plan.data.confirmation_token,confirm:true});assert.equal(sent.status,200,JSON.stringify(sent.data));
   assert.equal((await request('/followup/execute',{confirmation_token:plan.data.confirmation_token,confirm:true})).status,409);
  }finally{await new Promise(r=>server.close(r))}
 });
 await t.test('owner isolation and strict inputs',async()=>{
  const f=await fixture(),other=await fixture();await assert.rejects(s.prepareFollowup(other.p,f.camp,f.input),/campaign_not_found/);
  for(const input of [{...f.input,owner_id:f.owner},{items:[...f.input.items,...f.input.items]},{items:[{...f.input.items[0],recipient_id:f.rid}]}])await assert.rejects(s.prepareFollowup(f.p,f.camp,input),/followup_invalid/);
 });
 }finally{
 for(const table of ['cabinet_audit','cabinet_plans','cabinet_conversation_outcomes','cabinet_messages','cabinet_jobs','cabinet_drafts','cabinet_api_tokens','cabinet_campaigns','cabinet_connections','cabinet_sessions'])await query(`DELETE FROM ${table} WHERE owner_id=ANY($1::uuid[])`,[owners]);
 await query('DELETE FROM cabinet_accounts WHERE id=ANY($1::uuid[])',[owners]);await pool.end();
 }
});
