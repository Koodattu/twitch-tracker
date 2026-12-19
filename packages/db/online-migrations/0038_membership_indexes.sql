-- Run via psql outside a transaction. Keep both old indexes until both
-- alternatives are valid, including their predicates. A failed concurrent
-- build can leave an invalid index with the requested name.
\set ON_ERROR_STOP on
SET lock_timeout='3s';
SET statement_timeout='30min';
SET maintenance_work_mem='64MB';
SET max_parallel_maintenance_workers=0;
CREATE INDEX CONCURRENTLY IF NOT EXISTS membership_daily_user_idx
 ON public.membership_daily_summaries(chatter_user_id) WHERE chatter_user_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS raw_membership_time_idx
 ON public.raw_irc_records(received_at) WHERE parsed_command IN ('!JOIN','!PART');

DO $$
BEGIN
 IF NOT EXISTS (
   SELECT FROM pg_index WHERE indexrelid='public.membership_daily_user_idx'::regclass
     AND indisvalid AND indisready AND pg_get_indexdef(indexrelid)=
       'CREATE INDEX membership_daily_user_idx ON public.membership_daily_summaries USING btree (chatter_user_id) WHERE (chatter_user_id IS NOT NULL)'
 ) OR NOT EXISTS (
   SELECT FROM pg_index WHERE indexrelid='public.raw_membership_time_idx'::regclass
     AND indisvalid AND indisready AND pg_get_indexdef(indexrelid)=
       $index$CREATE INDEX raw_membership_time_idx ON public.raw_irc_records USING btree (received_at) WHERE (parsed_command = ANY (ARRAY['!JOIN'::text, '!PART'::text]))$index$
 ) THEN
   RAISE EXCEPTION 'Check replacement membership indexes before retiring old indexes';
 END IF;
END $$;

DROP INDEX CONCURRENTLY IF EXISTS public.membership_daily_user_day_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.raw_membership_expiry_idx;
