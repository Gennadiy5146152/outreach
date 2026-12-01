ALTER TABLE cabinet_plans DROP CONSTRAINT cabinet_plans_kind_check,
 ADD CONSTRAINT cabinet_plans_kind_check CHECK(kind IN ('launch','stop','queue_edit','one_off_launch','followup_launch'));
ALTER TABLE cabinet_jobs
 ADD COLUMN followup_anchor_job_id uuid,
 ADD COLUMN followup_snapshot text,
 ADD COLUMN followup_inbound_message_id bigint,
 ADD CONSTRAINT cabinet_followup_anchor FOREIGN KEY(followup_anchor_job_id,connection_id,recipient_id,owner_id)
  REFERENCES cabinet_jobs(id,connection_id,recipient_id,owner_id),
 ADD CONSTRAINT cabinet_followup_metadata CHECK(
  (followup_anchor_job_id IS NULL AND followup_snapshot IS NULL AND followup_inbound_message_id IS NULL)
  OR (followup_anchor_job_id IS NOT NULL AND followup_snapshot IS NOT NULL AND followup_snapshot ~ '^[a-f0-9]{32}$'
   AND followup_inbound_message_id IS NOT NULL AND followup_inbound_message_id>0 AND followup_anchor_job_id<>id));
CREATE UNIQUE INDEX cabinet_followup_once ON cabinet_jobs(connection_id,recipient_id,followup_inbound_message_id)
 WHERE followup_anchor_job_id IS NOT NULL AND status IN ('queued','sending','sent','uncertain');

-- Shared by the planning API and worker so that a queued reminder cannot outlive
-- the exact reviewed conversation. Match analytics' canonical conversation hash.
CREATE FUNCTION cabinet_followup_context(own uuid,camp uuid,conn uuid,recipient bigint)
RETURNS TABLE(snapshot text,last_inbound_id bigint,last_outbound_id bigint,last_direction text,last_sent_at timestamptz,inbound_count integer)
LANGUAGE sql STABLE AS $$
 WITH sent AS (
  SELECT j.id FROM cabinet_jobs j JOIN cabinet_messages anchor
   ON anchor.owner_id=j.owner_id AND anchor.job_id=j.id AND anchor.connection_id=j.connection_id
    AND anchor.recipient_id=j.recipient_id AND anchor.telegram_message_id=j.telegram_message_id AND anchor.direction='outbound'
  WHERE j.owner_id=own AND j.campaign_id=camp AND j.connection_id=conn AND j.recipient_id=recipient
   AND j.status='sent' AND j.completed_at IS NOT NULL
 )
 SELECT md5(COALESCE(string_agg(m.id::text||':'||m.telegram_message_id::text||':'||m.direction||':'||m.sent_at::text||':'||COALESCE(m.reply_to_message_id::text,'')||':'||md5(m.body),',' ORDER BY m.telegram_message_id,m.id),'')),
  max(m.telegram_message_id) FILTER(WHERE direction='inbound'),max(m.telegram_message_id) FILTER(WHERE direction='outbound'),
  (array_agg(m.direction ORDER BY m.telegram_message_id DESC,m.id DESC))[1],max(m.sent_at),
  count(*) FILTER(WHERE direction='inbound')::integer
 FROM cabinet_messages m JOIN sent s ON s.id=m.job_id
 WHERE m.owner_id=own AND m.connection_id=conn AND m.recipient_id=recipient;
$$;
CREATE FUNCTION cabinet_followup_allowed(own uuid,camp uuid,conn uuid,recipient bigint,anchor uuid,expected text,inbound bigint,at_time timestamptz)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(
  SELECT 1 FROM cabinet_followup_context(own,camp,conn,recipient) h
  JOIN cabinet_conversation_outcomes o ON o.owner_id=own AND o.campaign_id=camp AND o.recipient_id=recipient
  JOIN cabinet_jobs j ON j.id=anchor AND j.owner_id=own AND j.campaign_id=camp AND j.connection_id=conn AND j.recipient_id=recipient
  JOIN cabinet_drafts d ON d.id=j.draft_id AND d.owner_id=own
  WHERE j.status='sent' AND j.completed_at IS NOT NULL AND NOT d.stopped
   AND EXISTS(SELECT 1 FROM cabinet_messages m WHERE m.owner_id=own AND m.job_id=j.id AND m.direction='outbound' AND m.telegram_message_id=j.telegram_message_id)
   AND h.snapshot=expected AND o.snapshot=expected AND o.status='interested' AND o.follow_up_on IS NULL
   AND h.inbound_count>0 AND h.last_inbound_id=inbound AND h.last_direction='outbound'
   AND (h.last_sent_at AT TIME ZONE 'Europe/Moscow')::date < (at_time AT TIME ZONE 'Europe/Moscow')::date
   AND NOT EXISTS(SELECT 1 FROM cabinet_messages newer WHERE newer.owner_id=own AND newer.connection_id=conn AND newer.recipient_id=recipient
     AND newer.telegram_message_id>greatest(h.last_inbound_id,h.last_outbound_id))
   AND NOT EXISTS(SELECT 1 FROM cabinet_drafts stop WHERE stop.owner_id=own AND stop.recipient_id=recipient AND stop.stopped)
   AND NOT EXISTS(SELECT 1 FROM cabinet_conversation_outcomes negative WHERE negative.owner_id=own AND negative.recipient_id=recipient
     AND negative.status IN ('declined','not_target','booked','later'))
 );
$$;
