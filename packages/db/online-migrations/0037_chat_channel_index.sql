-- Run outside a transaction. The stream index handles scoped moderation.
-- Keep broadcaster FK checks indexed without a timestamp per message.
CREATE INDEX CONCURRENTLY IF NOT EXISTS chat_messages_channel_idx
 ON public.chat_message_records (broadcaster_user_id);

DO $$
BEGIN
 IF NOT EXISTS (
   SELECT FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
   WHERE i.indexrelid='public.chat_messages_channel_idx'::regclass
     AND i.indrelid='public.chat_message_records'::regclass AND a.attname='broadcaster_user_id'
     AND i.indisvalid AND i.indisready AND i.indpred IS NULL
 ) THEN
   RAISE EXCEPTION 'Check replacement channel index before retiring the old one';
 END IF;
END $$;

DROP INDEX CONCURRENTLY IF EXISTS public.chat_messages_channel_received_idx;
