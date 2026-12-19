SET LOCAL lock_timeout='5s';
--> statement-breakpoint
-- Activation is separate from schema installation. The existing writable
-- chat_messages view remains the ingestion/expiry path.
CREATE TABLE chat_archive_control (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 enabled boolean NOT NULL DEFAULT false,
 scheduled boolean NOT NULL DEFAULT false CHECK (NOT scheduled OR enabled),
 revision bigint NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO chat_archive_control DEFAULT VALUES;
--> statement-breakpoint
CREATE TABLE chat_archive_blocks (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 broadcaster_user_id bytea NOT NULL REFERENCES twitch_users(storage_key),
 twitch_stream_id bytea REFERENCES stream_sessions(storage_key),
 badges bytea[] NOT NULL,
 emotes bytea[] NOT NULL,
 CHECK (cardinality(badges) BETWEEN 1 AND 256 AND array_lower(badges,1)=1
   AND array_dims(badges)=array_dims(emotes))
);
--> statement-breakpoint
CREATE INDEX chat_archive_stream_idx ON chat_archive_blocks(twitch_stream_id);
--> statement-breakpoint
CREATE INDEX chat_archive_channel_idx ON chat_archive_blocks(broadcaster_user_id);
--> statement-breakpoint
-- Keep searchable text inline so a substring scan never detoasts an entire
-- block per message. Only opaque metadata needs positional decoding.
CREATE TABLE chat_archive_entries (
 twitch_message_id bytea PRIMARY KEY,
 block_id integer NOT NULL REFERENCES chat_archive_blocks(id),
 slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 256),
 chatter_user_id bytea REFERENCES twitch_users(storage_key),
 chatter_login text,
 raw_text text,
 received_at timestamptz NOT NULL,
 sent_at timestamptz,
 reply_parent_message_id bytea,
 shared_chat_source_channel_id bytea,
 unrelayed_source boolean,
 deleted_at timestamptz,
 cleared_at timestamptz,
 record_times bytea NOT NULL,
 updated_at timestamptz
);
--> statement-breakpoint
-- Single-column indexes let PostgreSQL deduplicate repeated keys.
CREATE INDEX chat_archive_user_idx ON chat_archive_entries(chatter_user_id);
--> statement-breakpoint
CREATE INDEX chat_archive_block_idx ON chat_archive_entries(block_id);
--> statement-breakpoint
CREATE INDEX chat_archive_received_brin ON chat_archive_entries USING brin(received_at)
 WITH(pages_per_range=32,autosummarize=on);
--> statement-breakpoint
CREATE INDEX chat_archive_event_brin ON chat_archive_entries USING brin((coalesce(sent_at,received_at)))
 WITH(pages_per_range=32,autosummarize=on);
--> statement-breakpoint
CREATE VIEW chat_archive_records AS
 SELECT e.twitch_message_id,b.broadcaster_user_id,b.twitch_stream_id,e.chatter_user_id,e.chatter_login,
   ''::text AS source,e.sent_at,e.received_at,''::text AS message_type,e.raw_text,
   b.badges[e.slot] AS badges,b.emotes[e.slot] AS emotes,e.reply_parent_message_id,
   e.shared_chat_source_channel_id,e.deleted_at,e.cleared_at,NULL::uuid AS raw_irc_message_id,
   NULL::uuid AS raw_eventsub_event_id,e.record_times,e.updated_at,e.unrelayed_source
 FROM chat_archive_entries e JOIN chat_archive_blocks b ON b.id=e.block_id;
--> statement-breakpoint
CREATE VIEW chat_history AS
 SELECT * FROM chat_messages
 UNION ALL
 SELECT twitch_message_id,broadcaster_user_id,twitch_stream_id,chatter_user_id,chatter_login,
   source,sent_at,received_at,message_type,raw_text,badges,emotes,reply_parent_message_id,
   shared_chat_source_channel_id,deleted_at,cleared_at,raw_irc_message_id,raw_eventsub_event_id,
   unpack_record_time(record_times,received_at),
   coalesce(updated_at,unpack_record_time(record_times,received_at)),unrelayed_source
 FROM chat_archive_records;
--> statement-breakpoint
-- Packing and expansion hold a conflicting table lock for one transaction.
-- The volatile trigger reads the current committed archive after obtaining
-- the insert's RowExclusive lock. Older snapshots must not bypass dedupe.
CREATE FUNCTION check_archived_chat_id() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
   -- A concurrent transfer changes this row. A stale snapshot must retry.
   PERFORM revision FROM public.chat_archive_control WHERE singleton FOR SHARE;
 END IF;
 IF EXISTS (SELECT FROM public.chat_archive_entries WHERE twitch_message_id=NEW.twitch_message_id) THEN
   IF TG_OP='INSERT' THEN RETURN NULL; END IF;
   RAISE unique_violation USING MESSAGE='Message ID is already archived';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_archive_dedupe BEFORE INSERT OR UPDATE OF twitch_message_id ON chat_message_records
 FOR EACH ROW EXECUTE FUNCTION check_archived_chat_id();
--> statement-breakpoint
CREATE FUNCTION pack_chat_history(batch_size integer, scheduled boolean DEFAULT false)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog,public SET jit=off AS $$
DECLARE
 moved integer; mismatches integer;
 cutoff timestamptz:=date_trunc('day',now(),'UTC')-interval '31 days';
BEGIN
 IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 4096 THEN RAISE EXCEPTION 'Invalid chat batch size'; END IF;
 IF (SELECT c.enabled AND (NOT $2 OR c.scheduled) FROM public.chat_archive_control c WHERE singleton FOR UPDATE) IS NOT TRUE THEN
   IF scheduled THEN RETURN 0; END IF;
   RAISE EXCEPTION 'Chat archive is disabled';
 END IF;
 -- Use the same lock order as erasure and expiry. Never wait behind a
 -- long-running writer in the periodic maintenance loop.
 PERFORM id FROM public.community_map_state WHERE id='current' FOR SHARE;
 IF scheduled THEN
   BEGIN
     LOCK TABLE public.chat_message_records IN SHARE ROW EXCLUSIVE MODE NOWAIT;
   EXCEPTION WHEN lock_not_available THEN RETURN 0;
   END;
 ELSE
   LOCK TABLE public.chat_message_records IN SHARE ROW EXCLUSIVE MODE;
 END IF;
 -- Stage a single bounded batch. DELETE ... RETURNING gives the exact
 -- physical tuples for verification. A mismatch aborts the whole transfer.
 WITH selected AS MATERIALIZED (
   SELECT c.ctid AS tid FROM public.chat_message_records c
   WHERE c.received_at<cutoff AND c.raw_irc_message_id IS NULL AND c.raw_eventsub_event_id IS NULL
     AND c.source='' AND c.message_type=''
   ORDER BY c.received_at,c.twitch_message_id LIMIT batch_size
 ), removed AS (
   DELETE FROM public.chat_message_records c USING selected s
   WHERE c.ctid=s.tid RETURNING c AS item
 ), numbered AS (
   SELECT item,row_number() OVER (PARTITION BY (item).broadcaster_user_id,(item).twitch_stream_id
     ORDER BY (item).received_at,(item).twitch_message_id)-1 AS n FROM removed
 ), starts AS MATERIALIZED (
   SELECT item,n,CASE WHEN n%256=0 THEN nextval('public.chat_archive_blocks_id_seq')::int END AS first_id FROM numbered
 ), staged AS MATERIALIZED (
   SELECT item,(n%256+1)::smallint AS slot,
     first_value(first_id) OVER (
       PARTITION BY (item).broadcaster_user_id,(item).twitch_stream_id,n/256 ORDER BY n
     ) AS block_id
   FROM starts
 ), blocks AS (
   INSERT INTO public.chat_archive_blocks(id,broadcaster_user_id,twitch_stream_id,badges,emotes)
   OVERRIDING SYSTEM VALUE
   SELECT block_id,(item).broadcaster_user_id,(item).twitch_stream_id,
     array_agg((item).badges ORDER BY slot),array_agg((item).emotes ORDER BY slot)
   FROM staged GROUP BY 1,2,3 RETURNING *
 ), entries AS (
   INSERT INTO public.chat_archive_entries(twitch_message_id,block_id,slot,chatter_user_id,chatter_login,raw_text,
     received_at,sent_at,reply_parent_message_id,shared_chat_source_channel_id,unrelayed_source,
     deleted_at,cleared_at,record_times,updated_at)
   SELECT (item).twitch_message_id,block_id,slot,(item).chatter_user_id,(item).chatter_login,(item).raw_text,
     (item).received_at,(item).sent_at,(item).reply_parent_message_id,(item).shared_chat_source_channel_id,
     (item).unrelayed_source,(item).deleted_at,(item).cleared_at,(item).record_times,(item).updated_at
   FROM staged RETURNING *
 )
 SELECT count(*),count(*) FILTER (WHERE ROW(
   e.twitch_message_id,b.broadcaster_user_id,b.twitch_stream_id,e.chatter_user_id,e.chatter_login,
   ''::text,e.sent_at,e.received_at,''::text,e.raw_text,b.badges[e.slot],b.emotes[e.slot],
   e.reply_parent_message_id,e.shared_chat_source_channel_id,e.deleted_at,e.cleared_at,
   NULL::uuid,NULL::uuid,e.record_times,e.updated_at,e.unrelayed_source
 )::public.chat_message_records IS DISTINCT FROM s.item)
 INTO moved,mismatches FROM staged s LEFT JOIN entries e ON e.twitch_message_id=(s.item).twitch_message_id
 LEFT JOIN blocks b ON b.id=e.block_id;
 IF mismatches<>0 THEN RAISE EXCEPTION 'Chat archive round trip failed'; END IF;
 IF moved>0 THEN UPDATE public.chat_archive_control SET revision=revision+1 WHERE singleton; END IF;
 RETURN moved;
END $$;
--> statement-breakpoint
CREATE FUNCTION unpack_chat_history(block_limit integer) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog,public SET jit=off AS $$
DECLARE ids integer[]; moved integer; original public.chat_message_records[];
BEGIN
 IF block_limit IS NULL OR block_limit NOT BETWEEN 1 AND 16 THEN RAISE EXCEPTION 'Invalid chat block limit'; END IF;
 IF (SELECT enabled FROM public.chat_archive_control WHERE singleton FOR UPDATE) THEN
   RAISE EXCEPTION 'Disable chat archive before expansion';
 END IF;
 PERFORM id FROM public.community_map_state WHERE id='current' FOR SHARE;
 LOCK TABLE public.chat_message_records IN SHARE ROW EXCLUSIVE MODE;
 SELECT array_agg(id) INTO ids FROM (SELECT id FROM public.chat_archive_blocks ORDER BY id LIMIT block_limit) b;
 IF ids IS NULL THEN RETURN 0; END IF;
 SELECT array_agg(ROW(a.*)::public.chat_message_records ORDER BY a.twitch_message_id) INTO original
 FROM public.chat_archive_records a JOIN public.chat_archive_entries e USING(twitch_message_id)
 WHERE e.block_id=ANY(ids);
 IF cardinality(original) IS DISTINCT FROM (SELECT sum(cardinality(badges)) FROM public.chat_archive_blocks WHERE id=ANY(ids)) THEN
   RAISE EXCEPTION 'Incomplete archive block';
 END IF;
 DELETE FROM public.chat_archive_entries WHERE block_id=ANY(ids);
 DELETE FROM public.chat_archive_blocks WHERE id=ANY(ids);
 INSERT INTO public.chat_message_records SELECT * FROM unnest(original);
 GET DIAGNOSTICS moved=ROW_COUNT;
 IF moved<>cardinality(original) THEN RAISE EXCEPTION 'Chat expansion mismatch'; END IF;
 UPDATE public.chat_archive_control SET revision=revision+1 WHERE singleton;
 RETURN moved;
END $$;
--> statement-breakpoint
-- Privacy requests already own the community state lock. Rewrite each
-- affected block once, including all messages matched by historical login.
CREATE FUNCTION redact_archived_chat(subject bytea, login text) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog,public SET jit=off AS $$
DECLARE affected integer;
BEGIN
 WITH erased AS (
   UPDATE public.chat_archive_entries SET chatter_user_id=NULL,chatter_login=NULL,raw_text=NULL,updated_at=now()
   WHERE chatter_user_id=subject OR (login<>'' AND chatter_login=login)
   RETURNING block_id,slot
 ), positions AS (
   SELECT block_id,array_agg(slot) AS slots FROM erased GROUP BY block_id
 )
 UPDATE public.chat_archive_blocks b SET (badges,emotes)=(
   SELECT
     array_agg(CASE WHEN n=ANY(p.slots) THEN decode('00','hex') ELSE badge END ORDER BY n),
     array_agg(CASE WHEN n=ANY(p.slots) THEN decode('00','hex') ELSE emote END ORDER BY n)
   FROM unnest(b.badges,b.emotes) WITH ORDINALITY AS x(badge,emote,n)
 ) FROM positions p WHERE b.id=p.block_id;
 GET DIAGNOSTICS affected=ROW_COUNT;
 RETURN affected;
END $$;
