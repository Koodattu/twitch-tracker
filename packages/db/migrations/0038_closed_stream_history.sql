SET LOCAL lock_timeout='5s';
--> statement-breakpoint
-- Each job makes resumable passes over stream IDs. The cursor is an
-- optimization only. Late observations are reconsidered on the next pass.
CREATE TABLE stream_history_control (
 kind text PRIMARY KEY CHECK(kind IN ('viewers','activity')),
 enabled boolean NOT NULL DEFAULT false,
 scheduled boolean NOT NULL DEFAULT false CHECK(NOT scheduled OR enabled),
 after_stream bytea,
 revision bigint NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO stream_history_control(kind) VALUES ('viewers'),('activity');
--> statement-breakpoint
CREATE TABLE viewer_history_blocks (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 twitch_stream_id bytea NOT NULL REFERENCES stream_sessions(storage_key),
 broadcaster_user_id bytea NOT NULL REFERENCES twitch_users(storage_key),
 last_at timestamptz NOT NULL,
 ids uuid[] NOT NULL,
 observed timestamptz[] NOT NULL,
 viewers integer[] NOT NULL,
 runs uuid[] NOT NULL,
 times bytea[] NOT NULL,
 updates timestamptz[] NOT NULL,
 CHECK (cardinality(ids) BETWEEN 1 AND 256 AND array_lower(ids,1)=1
   AND array_dims(ids)=array_dims(observed) AND array_dims(ids)=array_dims(viewers)
   AND array_dims(ids)=array_dims(runs) AND array_dims(ids)=array_dims(times)
   AND array_dims(ids)=array_dims(updates) AND last_at=observed[cardinality(ids)])
);
--> statement-breakpoint
CREATE INDEX viewer_history_stream_idx ON viewer_history_blocks(twitch_stream_id);
--> statement-breakpoint
CREATE INDEX viewer_history_channel_idx ON viewer_history_blocks(broadcaster_user_id,last_at);
--> statement-breakpoint
CREATE INDEX viewer_history_last_idx ON viewer_history_blocks(last_at);
--> statement-breakpoint
-- Two disjoint, bounded sets of UUID suffixes keep the GIN dictionary small.
-- Collisions only nominate a block. Always check the full UUID as well.
CREATE FUNCTION viewer_id_parts(keys uuid[]) RETURNS integer[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
 SELECT array_agg(v) FROM unnest(keys) k CROSS JOIN LATERAL
   (VALUES (get_byte(uuid_send(k),12)*256+get_byte(uuid_send(k),13)),
           (65536+get_byte(uuid_send(k),14)*256+get_byte(uuid_send(k),15))) parts(v)
$$;
--> statement-breakpoint
CREATE INDEX viewer_history_ids_idx ON viewer_history_blocks USING gin(viewer_id_parts(ids)) WITH(fastupdate=off);
--> statement-breakpoint
-- Only observations without metadata changes are packed. The most recent
-- observation per stream and all title/category anchors stay live.
CREATE VIEW viewer_history_records AS
 SELECT b.id AS block_id,p.slot,p.id,b.twitch_stream_id,b.broadcaster_user_id,p.observed_at,p.viewer_count,
   NULL::text AS title,NULL::text AS category_id,NULL::text AS category_name,NULL::text AS language,
   decode('025b5d','hex') AS tags,NULL::text AS thumbnail_url,p.source_run_id,p.record_times,p.updated_at
 FROM viewer_history_blocks b CROSS JOIN LATERAL
   unnest(b.ids,b.observed,b.viewers,b.runs,b.times,b.updates) WITH ORDINALITY
   AS p(id,observed_at,viewer_count,source_run_id,record_times,updated_at,slot);
--> statement-breakpoint
CREATE VIEW stream_snapshot_history AS
 SELECT * FROM stream_snapshots
 UNION ALL
 SELECT id,twitch_stream_id,broadcaster_user_id,observed_at,viewer_count,title,category_id,category_name,
   language,tags,thumbnail_url,source_run_id,unpack_record_time(record_times,observed_at),
   coalesce(updated_at,unpack_record_time(record_times,observed_at))
 FROM viewer_history_records;
--> statement-breakpoint
-- Expand only blocks that intersect a rollup window. Metadata and UUIDs
-- are not needed to compute viewer aggregates.
CREATE FUNCTION viewer_samples_since(since_at timestamptz)
RETURNS TABLE(twitch_stream_id bytea,broadcaster_user_id bytea,observed_at timestamptz,viewer_count integer)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
 SELECT s.twitch_stream_id,s.broadcaster_user_id,s.observed_at,s.viewer_count
 FROM public.stream_snapshot_records s WHERE s.observed_at>=since_at
 UNION ALL
 SELECT b.twitch_stream_id,b.broadcaster_user_id,p.at,p.viewers
 FROM public.viewer_history_blocks b CROSS JOIN LATERAL unnest(b.observed,b.viewers) p(at,viewers)
 WHERE b.last_at>=since_at AND p.at>=since_at
$$;
--> statement-breakpoint
CREATE TABLE activity_history_blocks (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 twitch_stream_id bytea NOT NULL REFERENCES stream_sessions(storage_key),
 bucket_minutes integer NOT NULL,
 first_at timestamptz NOT NULL,
 last_at timestamptz NOT NULL,
 items stream_activity_buckets[] NOT NULL,
 CHECK (cardinality(items) BETWEEN 1 AND 256 AND array_lower(items,1)=1 AND first_at<=last_at)
);
--> statement-breakpoint
CREATE INDEX activity_history_stream_idx ON activity_history_blocks(twitch_stream_id,bucket_minutes,first_at);
--> statement-breakpoint
CREATE INDEX activity_history_last_idx ON activity_history_blocks(bucket_minutes,last_at);
--> statement-breakpoint
CREATE VIEW stream_activity_history AS
 SELECT * FROM stream_activity_buckets
 UNION ALL
 SELECT b.twitch_stream_id,a.bucket_start,b.bucket_minutes,a.viewer_count_min,a.viewer_count_max,
   a.viewer_count_avg,a.message_count,a.join_count,a.part_count,a.active_chatter_count,
   a.event_counts,a.created_at,a.updated_at
 FROM activity_history_blocks b CROSS JOIN LATERAL unnest(b.items) a;
--> statement-breakpoint
-- Keep channel reads parameterized by the selected sessions. An unrestricted
-- join can otherwise expand every channel's blocks before filtering.
CREATE VIEW channel_activity_history AS
 SELECT s.broadcaster_user_id,s.twitch_stream_id AS stream_label,a.*
 FROM stream_sessions s CROSS JOIN LATERAL (
   SELECT * FROM stream_activity_history WHERE twitch_stream_id=s.storage_key OFFSET 0
 ) a;
--> statement-breakpoint
-- EXISTS otherwise favors a sequential scan of TOASTed UUIDs on a miss.
CREATE FUNCTION guard_closed_stream_key() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public SET enable_seqscan=off AS $$
BEGIN
 IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
   PERFORM revision FROM public.stream_history_control WHERE kind=TG_ARGV[0] FOR SHARE;
 END IF;
 IF TG_ARGV[0]='viewers' THEN
   IF EXISTS(SELECT FROM public.viewer_history_blocks WHERE viewer_id_parts(ids) @> viewer_id_parts(ARRAY[NEW.id]) AND NEW.id=ANY(ids)) THEN
     RAISE unique_violation USING MESSAGE='Viewer observation already archived';
   END IF;
 ELSIF EXISTS(
   SELECT FROM public.activity_history_blocks b CROSS JOIN LATERAL unnest(b.items) a
   WHERE b.twitch_stream_id=NEW.twitch_stream_id AND b.bucket_minutes=NEW.bucket_minutes
     AND NEW.bucket_start BETWEEN b.first_at AND b.last_at AND a.bucket_start=NEW.bucket_start
 ) THEN
   RAISE unique_violation USING MESSAGE='Reopen archived activity before updating';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER viewer_history_guard BEFORE INSERT OR UPDATE OF id ON stream_snapshot_records
 FOR EACH ROW EXECUTE FUNCTION guard_closed_stream_key('viewers');
--> statement-breakpoint
-- AFTER avoids a cold lookup for each unchanged ON CONFLICT rollup row.
CREATE TRIGGER activity_history_guard AFTER INSERT OR UPDATE OF twitch_stream_id,bucket_minutes,bucket_start ON stream_activity_buckets
 FOR EACH ROW EXECUTE FUNCTION guard_closed_stream_key('activity');
--> statement-breakpoint
CREATE FUNCTION pack_stream_history(job text, stream_limit integer, automatic boolean DEFAULT false)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog,public SET timezone='UTC' SET jit=off AS $$
DECLARE
 position_key bytea; s record; n integer; moved integer:=0; processed integer:=0;
 block bigint; chunk record; latest uuid; removed integer;
 cutoff timestamptz:=date_trunc('day',now())-interval '7 days';
BEGIN
 IF stream_limit IS NULL OR stream_limit NOT BETWEEN 1 AND 64 THEN RAISE EXCEPTION 'Invalid stream limit'; END IF;
 SELECT after_stream INTO position_key FROM public.stream_history_control
 WHERE kind=job AND enabled AND (NOT automatic OR scheduled) FOR UPDATE;
 IF NOT FOUND THEN
   IF automatic THEN RETURN 0; END IF;
   RAISE EXCEPTION 'Stream history job disabled or unknown';
 END IF;
 -- Return -1 on contention so a caller cannot mistake a skip for end of pass.
 BEGIN
   IF job='viewers' THEN
     LOCK TABLE public.stream_snapshot_records IN SHARE ROW EXCLUSIVE MODE NOWAIT;
   ELSE
     LOCK TABLE public.stream_activity_buckets IN SHARE ROW EXCLUSIVE MODE NOWAIT;
   END IF;
 EXCEPTION WHEN lock_not_available THEN RETURN -1;
 END;
 FOR s IN
   SELECT storage_key,encode_external_key(broadcaster_user_id) AS channel
   FROM public.stream_sessions WHERE storage_key>coalesce(position_key,decode('','hex'))
     AND ended_at<cutoff ORDER BY storage_key LIMIT stream_limit
 LOOP
   processed:=processed+1;
   n:=0;
   IF job='viewers' THEN
     SELECT id INTO latest FROM public.stream_snapshot_records
     WHERE twitch_stream_id=s.storage_key ORDER BY observed_at DESC,id DESC LIMIT 1;
     WITH selected AS (
       SELECT * FROM public.stream_snapshot_records
       WHERE twitch_stream_id=s.storage_key AND broadcaster_user_id=s.channel
         AND observed_at<cutoff AND id<>latest AND title IS NULL AND category_id IS NULL
         AND category_name IS NULL AND language IS NULL AND thumbnail_url IS NULL
         AND tags=decode('025b5d','hex')
       ORDER BY observed_at,id LIMIT 256
     )
     INSERT INTO public.viewer_history_blocks(twitch_stream_id,broadcaster_user_id,last_at,ids,observed,viewers,runs,times,updates)
     SELECT s.storage_key,s.channel,max(observed_at),array_agg(id ORDER BY observed_at,id),
       array_agg(observed_at ORDER BY observed_at,id),array_agg(viewer_count ORDER BY observed_at,id),
       array_agg(source_run_id ORDER BY observed_at,id),array_agg(record_times ORDER BY observed_at,id),
       array_agg(updated_at ORDER BY observed_at,id) FROM selected HAVING count(*)>=8
     RETURNING id INTO block;
     IF FOUND THEN
       WITH archived AS MATERIALIZED (SELECT * FROM public.viewer_history_records WHERE block_id=block),
       retired AS (
         DELETE FROM public.stream_snapshot_records r USING archived a WHERE r.id=a.id RETURNING r AS original
       )
       SELECT count(*),count(*) FILTER(WHERE r.original IS NOT DISTINCT FROM ROW(a.id,a.twitch_stream_id,
         a.broadcaster_user_id,a.observed_at,a.viewer_count,a.title,a.category_id,a.category_name,
         a.language,a.tags,a.thumbnail_url,a.source_run_id,a.record_times,a.updated_at)::public.stream_snapshot_records)
       INTO n,removed FROM archived a LEFT JOIN retired r ON (r.original).id=a.id;
       IF n<>removed OR n=0 THEN RAISE EXCEPTION 'Viewer transfer mismatch'; END IF;
     END IF;
   ELSE
     FOR chunk IN
       WITH selected AS (
         SELECT a AS item FROM public.stream_activity_buckets a
         WHERE twitch_stream_id=s.storage_key AND bucket_start<cutoff
         ORDER BY bucket_start,bucket_minutes LIMIT 256
       )
       SELECT (item).bucket_minutes AS minutes,array_agg(item ORDER BY (item).bucket_start) AS items,
         min((item).bucket_start) AS first_at,max((item).bucket_start) AS last_at
       FROM selected GROUP BY 1
     LOOP
       INSERT INTO public.activity_history_blocks(twitch_stream_id,bucket_minutes,first_at,last_at,items)
       VALUES(s.storage_key,chunk.minutes,chunk.first_at,chunk.last_at,chunk.items) RETURNING id INTO block;
       IF (SELECT items FROM public.activity_history_blocks WHERE id=block) IS DISTINCT FROM chunk.items THEN
         RAISE EXCEPTION 'Activity block mismatch';
       END IF;
       DELETE FROM public.stream_activity_buckets a USING unnest(chunk.items) r
       WHERE a.twitch_stream_id=r.twitch_stream_id AND a.bucket_start=r.bucket_start AND a.bucket_minutes=r.bucket_minutes;
       GET DIAGNOSTICS removed=ROW_COUNT;
       IF removed<>cardinality(chunk.items) THEN RAISE EXCEPTION 'Activity transfer mismatch'; END IF;
       n:=n+removed;
     END LOOP;
   END IF;
   moved:=moved+n;
   -- Revisit an unusually long stream on the next bounded transaction.
   IF n=256 THEN position_key:=coalesce(position_key,decode('','hex')); EXIT; END IF;
   position_key:=s.storage_key;
   EXIT WHEN moved>=4096;
 END LOOP;
 IF processed<stream_limit AND n IS DISTINCT FROM 256 AND moved<4096 THEN position_key:=NULL; END IF;
 UPDATE public.stream_history_control SET after_stream=position_key,revision=revision+1 WHERE kind=job;
 RETURN moved;
END $$;
--> statement-breakpoint
-- Ordinary rollback restores all fields. A wide historical aggregation
-- reopens only overlapping blocks before applying its native ON CONFLICT
-- updates, retaining previously counted events and original creation times.
CREATE FUNCTION open_stream_history(job text, resolution integer DEFAULT NULL, since_at timestamptz DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog,public SET jit=off AS $$
DECLARE targets bigint[]; expected integer; moved integer; active boolean;
BEGIN
 SELECT enabled INTO STRICT active FROM public.stream_history_control WHERE kind=job FOR UPDATE;
 IF resolution IS NULL AND since_at IS NULL THEN
   IF active THEN RAISE EXCEPTION 'Disable stream history before expanding'; END IF;
 ELSIF job<>'activity' OR resolution IS NULL OR since_at IS NULL THEN
   RAISE EXCEPTION 'Invalid historical repair window';
 END IF;
 IF job='viewers' THEN
   LOCK TABLE public.stream_snapshot_records IN SHARE ROW EXCLUSIVE MODE;
   SELECT array_agg(id),sum(n) INTO targets,expected FROM (
     SELECT id,cardinality(ids) AS n FROM public.viewer_history_blocks ORDER BY id LIMIT 16
   ) batch;
   IF targets IS NULL THEN RETURN 0; END IF;
   -- Delete in a separate statement so the uniqueness guard sees the
   -- removal before the first restored row is reinserted.
   DECLARE originals public.stream_snapshot_records[];
   BEGIN
     SELECT array_agg(ROW(id,twitch_stream_id,broadcaster_user_id,observed_at,viewer_count,title,
       category_id,category_name,language,tags,thumbnail_url,source_run_id,record_times,updated_at)
       ::public.stream_snapshot_records) INTO originals FROM public.viewer_history_records WHERE block_id=ANY(targets);
     DELETE FROM public.viewer_history_blocks WHERE id=ANY(targets);
     INSERT INTO public.stream_snapshot_records SELECT * FROM unnest(originals);
     GET DIAGNOSTICS moved=ROW_COUNT;
   END;
 ELSE
   SELECT array_agg(id),sum(n) INTO targets,expected FROM (
     SELECT id,cardinality(items) AS n FROM public.activity_history_blocks
     WHERE resolution IS NULL OR (bucket_minutes=resolution AND last_at>=since_at)
     ORDER BY id LIMIT 16
   ) batch;
   IF targets IS NULL THEN RETURN 0; END IF;
   LOCK TABLE public.stream_activity_buckets IN SHARE ROW EXCLUSIVE MODE;
   DECLARE originals public.stream_activity_buckets[];
   BEGIN
     SELECT array_agg(a) INTO originals FROM public.activity_history_blocks b
     CROSS JOIN LATERAL unnest(b.items) a WHERE b.id=ANY(targets);
     DELETE FROM public.activity_history_blocks WHERE id=ANY(targets);
     INSERT INTO public.stream_activity_buckets SELECT * FROM unnest(originals);
     GET DIAGNOSTICS moved=ROW_COUNT;
   END;
 END IF;
 IF moved<>expected THEN RAISE EXCEPTION 'Stream history expansion mismatch'; END IF;
 UPDATE public.stream_history_control SET after_stream=NULL,revision=revision+1 WHERE kind=job;
 RETURN moved;
END $$;
