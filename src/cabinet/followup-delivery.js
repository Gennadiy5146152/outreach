import crypto from 'node:crypto';
import {assertScope,digest,fail,randomSecret,text,uuid} from './security.js';

function access(p,id){
 for(const scope of ['outreach:read','outreach:draft','outreach:send'])assertScope(p,scope,id);
 if(p.kind==='token'&&p.all_campaigns!==true)throw fail('scope_denied',403);
}
function items(input){
 if(!input||Array.isArray(input)||Object.keys(input).some(k=>!['items','prioritize_today'].includes(k))||(input.prioritize_today!==undefined&&typeof input.prioritize_today!=='boolean')||!Array.isArray(input.items)||!input.items.length||input.items.length>20)throw fail('followup_invalid');
 const result=input.items.map(i=>{
  if(!i||Array.isArray(i)||Object.keys(i).sort().join(',')!=='body,expected_snapshot,job_id'||typeof i.expected_snapshot!=='string'||!/^[a-f0-9]{32}$/.test(i.expected_snapshot))throw fail('followup_invalid');
  text(i.body);return{job_id:uuid(i.job_id),expected_snapshot:i.expected_snapshot,body:i.body};
 });
 if(new Set(result.map(i=>i.job_id)).size!==result.length)throw fail('followup_invalid');
 return result;
}
export function createFollowupDelivery({campaign,ownerTransaction,scheduleJobs,now,sendEnabled,audit}){
 async function snapshot(p,id,input,db){
  access(p,id);
  await db.query('SELECT id FROM cabinet_campaigns WHERE owner_id=$1 AND id=$2 FOR UPDATE',[p.owner_id,id]);
  let c=await campaign(p,id,'outreach:send',db);
  await db.query('SELECT id FROM cabinet_connections WHERE owner_id=$1 AND id=$2 FOR SHARE',[p.owner_id,c.connection_id]);
  c=await campaign(p,id,'outreach:send',db);
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',['cabinet-replies:'+c.connection_id]);
  if((await db.query(`SELECT 1 FROM cabinet_campaigns WHERE owner_id=$1 AND connection_id=$2 AND id<>$3
   AND (daily_limit<>$4 OR window_start<>$5::time OR window_end<>$6::time) LIMIT 1`,[p.owner_id,c.connection_id,id,c.daily_limit,c.window_start,c.window_end])).rowCount)throw fail('connection_schedule_conflict',409);
  const rows=[];
  for(const item of input){
   const {rows:[row]}=await db.query(`SELECT j.id,j.draft_id,j.address,j.recipient_id::text,j.recipient_source,d.name,d.source_url,
    h.snapshot,h.last_inbound_id::text,h.last_outbound_id::text,h.last_sent_at,
    cabinet_followup_allowed(j.owner_id,j.campaign_id,j.connection_id,j.recipient_id,j.id,$4,h.last_inbound_id,$5) allowed,
    EXISTS(SELECT 1 FROM cabinet_jobs active WHERE active.owner_id=j.owner_id AND active.recipient_id=j.recipient_id
      AND (active.status IN ('queued','sending','uncertain') OR (active.followup_inbound_message_id=h.last_inbound_id AND active.status='sent'))) used
    FROM cabinet_jobs j JOIN cabinet_drafts d ON d.id=j.draft_id AND d.owner_id=j.owner_id
    CROSS JOIN LATERAL cabinet_followup_context(j.owner_id,j.campaign_id,j.connection_id,j.recipient_id) h
    WHERE j.owner_id=$1 AND j.campaign_id=$2 AND j.connection_id=$3 AND j.id=$6`,[p.owner_id,id,c.connection_id,item.expected_snapshot,now(),item.job_id]);
   rows.push(row??null);
  }
  const jobs=(await db.query(`SELECT id,campaign_id,status,address,recipient_id::text,body,followup_anchor_job_id,one_off_day,
   scheduled_at,COALESCE(attempted_at,scheduled_at)::text slot FROM cabinet_jobs
   WHERE connection_id=$1 AND (status IN ('queued','sending','sent','failed','uncertain') OR attempted_at IS NOT NULL) ORDER BY id`,[c.connection_id])).rows;
  const settings={id:c.id,connection_id:c.connection_id,revision:c.revision,paused:c.paused,daily_limit:c.daily_limit,window_start:c.window_start,window_end:c.window_end,
   username:c.username,sender:c.telegram_user_id,generation:c.connection_generation,status:c.connection_status,error:c.connection_error};
  return{c,rows,jobs,hash:digest(JSON.stringify({settings,rows,jobs,input})),eligible:rows.every(r=>r?.allowed&&!r.used)&&new Set(rows.filter(Boolean).map(r=>r.recipient_id)).size===input.length};
 }
 function ready(s){
  if(!sendEnabled)throw fail('telegram_sending_disabled',503);
  if(s.c.connection_status!=='connected'||!s.c.heartbeat_at||now()-new Date(s.c.heartbeat_at)>60000)throw fail('telegram_not_connected',409);
  if(s.c.connection_error)throw fail('telegram_connection_attention_required',409);
  if(s.c.paused)throw fail('followup_campaign_paused',409);
  if(!s.eligible)throw fail('followup_not_eligible',409);
 }
 async function prepareFollowup(p,id,input){
  access(p,id);id=uuid(id);const selected=items(input);
  return ownerTransaction(p,async db=>{
   const s=await snapshot(p,id,selected,db);ready(s);
   let slots,rescheduled=[];
   if(input.prioritize_today===true){
    const day=new Date(now().getTime()+10800000).toISOString().slice(0,10);
    const displaced=s.jobs.filter(j=>j.campaign_id===id&&j.status==='queued'&&!j.followup_anchor_job_id&&!j.one_off_day&&
     new Date(j.scheduled_at)>=new Date(now().getTime()+60000)&&new Date(new Date(j.scheduled_at).getTime()+10800000).toISOString().slice(0,10)===day)
     .sort((a,b)=>new Date(a.scheduled_at)-new Date(b.scheduled_at)||a.id.localeCompare(b.id)).slice(0,selected.length);
    if(displaced.length!==selected.length)throw fail('followup_priority_capacity',409);
    slots=displaced.map(j=>new Date(j.scheduled_at).toISOString());
    // Each replacement occupies the same slot; moved cold jobs append after the
    // existing queue, preserving all other jobs, quota and the daily window.
    const later=scheduleJobs({...s.c,now:now(),occupied:s.jobs,count:displaced.length});
    rescheduled=displaced.map((j,i)=>({job_id:j.id,address:j.address,recipient_id:j.recipient_id,body:j.body,old_scheduled_at:slots[i],scheduled_at:later[i]}));
   }else slots=scheduleJobs({...s.c,now:now(),occupied:s.jobs,count:selected.length});
   const preview={kind:'followup_launch',campaign_id:id,campaign:s.c.name,sender:s.c.username,sender_id:String(s.c.telegram_user_id),connection_id:s.c.connection_id,
    daily_limit:s.c.daily_limit,window_start:s.c.window_start,window_end:s.c.window_end,rescheduled,
    items:s.rows.map((r,i)=>({...selected[i],draft_id:r.draft_id,address:r.address,recipient_id:r.recipient_id,recipient_source:r.recipient_source,name:r.name,source_url:r.source_url,
     last_inbound_message_id:r.last_inbound_id,last_outbound_message_id:r.last_outbound_id,last_message_at:r.last_sent_at,scheduled_at:slots[i]}))};
   const token=randomSecret('plan_');
   await db.query(`INSERT INTO cabinet_plans(token_hash,owner_id,actor_key,kind,campaign_id,draft_ids,snapshot,preview,expires_at)
    VALUES($1,$2,$3,'followup_launch',$4,$5,$6,$7,clock_timestamp()+interval '10 minutes')`,[digest(token),p.owner_id,p.actor_key,id,s.rows.map(r=>r.draft_id),s.hash,preview]);
   return{confirmation_token:token,requires_confirmation:true,expires_in_seconds:600,preview};
  });
 }
 async function executeFollowup(p,input){
  access(p);
  if(!input||Array.isArray(input)||Object.keys(input).some(k=>!['confirmation_token','confirm'].includes(k)))throw fail('followup_invalid');
  if(input.confirm!==true)throw fail('confirmation_required');
  if(typeof input.confirmation_token!=='string'||input.confirmation_token.length<20||input.confirmation_token.length>200)throw fail('confirmation_invalid',409);
  return ownerTransaction(p,async db=>{
   const{rows:[plan]}=await db.query('SELECT * FROM cabinet_plans WHERE token_hash=$1 AND owner_id=$2 AND actor_key=$3 AND consumed_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE',[digest(input.confirmation_token),p.owner_id,p.actor_key]);
   if(!plan)throw fail('confirmation_invalid',409);
   if(plan.kind!=='followup_launch')throw fail('confirmation_wrong_action',409);
   const selected=items({items:plan.preview.items.map(({job_id,body,expected_snapshot})=>({job_id,body,expected_snapshot}))});
   const s=await snapshot(p,plan.campaign_id,selected,db);
   if(!s.eligible||s.hash!==plan.snapshot)throw fail('plan_changed',409);ready(s);
   for(const move of plan.preview.rescheduled??[]){
    if(new Date(move.old_scheduled_at)<now()||new Date(move.scheduled_at)<now())throw fail('plan_schedule_expired',409);
    const changed=await db.query(`UPDATE cabinet_jobs SET scheduled_at=$4 WHERE owner_id=$1 AND campaign_id=$2 AND id=$3
     AND status='queued' AND followup_anchor_job_id IS NULL AND one_off_day IS NULL RETURNING id`,[p.owner_id,plan.campaign_id,move.job_id,move.scheduled_at]);
    if(changed.rowCount!==1)throw fail('plan_changed',409);
   }
   for(const item of plan.preview.items){
    if(new Date(item.scheduled_at)<now())throw fail('plan_schedule_expired',409);
    const random=(BigInt('0x'+crypto.randomBytes(8).toString('hex'))&((1n<<63n)-1n))||1n;
    await db.query(`INSERT INTO cabinet_jobs(owner_id,draft_id,campaign_id,connection_id,address,recipient_id,body,random_id,scheduled_at,recipient_source,
     followup_anchor_job_id,followup_snapshot,followup_inbound_message_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [p.owner_id,item.draft_id,plan.campaign_id,s.c.connection_id,item.address,item.recipient_id,item.body,String(random),item.scheduled_at,item.recipient_source??null,item.job_id,item.expected_snapshot,item.last_inbound_message_id]);
   }
   await db.query('UPDATE cabinet_campaigns SET revision=revision+1 WHERE owner_id=$1 AND id=$2',[p.owner_id,plan.campaign_id]);
   await db.query('UPDATE cabinet_plans SET consumed_at=now() WHERE token_hash=$1',[plan.token_hash]);
   await audit(p,'reviewed_followup_launched',plan.campaign_id,db);
   return{ok:true,kind:'followup_launch',count:selected.length};
  });
 }
 return{prepareFollowup,executeFollowup};
}
