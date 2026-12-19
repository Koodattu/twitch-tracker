SET LOCAL lock_timeout='5s';
--> statement-breakpoint
-- Preserve native user FKs, identity resolution and active rollups. Only
-- canonical login-only rows from finished, unqueued streams can move.
CREATE TABLE membership_history_control (
 kind text PRIMARY KEY CHECK(kind='membership'),
 enabled boolean NOT NULL DEFAULT false,
 scheduled boolean NOT NULL DEFAULT false CHECK(NOT scheduled OR enabled),
 after_context integer,
 revision bigint NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO membership_history_control(kind) VALUES ('membership');
--> statement-breakpoint
CREATE TABLE membership_history_blocks (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 context_id integer NOT NULL REFERENCES membership_event_contexts(id),
 day date NOT NULL,
 items membership_daily_summaries[] NOT NULL,
 CHECK (cardinality(items) BETWEEN 1 AND 256 AND array_lower(items,1)=1)
);
--> statement-breakpoint
CREATE INDEX membership_history_context_idx ON membership_history_blocks(context_id,day);
--> statement-breakpoint
CREATE INDEX membership_history_day_idx ON membership_history_blocks(day);
--> statement-breakpoint
-- Candidate lookup only. Do not retain cleartext logins as GIN dictionary
-- keys after erasure. Always recheck the original spelling, including case.
CREATE FUNCTION membership_login_hints(items membership_daily_summaries[]) RETURNS integer[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
 SELECT array_agg(hashtext(chatter_login)) FROM unnest(items)
$$;
--> statement-breakpoint
CREATE INDEX membership_history_login_idx ON membership_history_blocks
 USING gin(membership_login_hints(items)) WITH(fastupdate=off);
--> statement-breakpoint
CREATE VIEW membership_daily_history AS
 SELECT * FROM membership_daily_summaries
 UNION ALL
 SELECT b.context_id,m.subject_key,b.day,m.chatter_user_id,m.chatter_login,m.join_count,m.part_count,
   m.matched_milliseconds,m.estimated_milliseconds,m.unmatched_join_count,m.unmatched_part_count,
   m.repeated_join_count,m.repeated_part_count,m.first_observed_at,m.last_observed_at,
   m.community_event_count,m.community_first_at,m.community_last_at
 FROM membership_history_blocks b CROSS JOIN LATERAL unnest(b.items) m;
--> statement-breakpoint
CREATE FUNCTION membership_for_subject(account text, login text) RETURNS SETOF membership_daily_summaries
LANGUAGE sql STABLE PARALLEL SAFE AS $$
 SELECT * FROM public.membership_daily_summaries WHERE chatter_user_id=account
    OR (chatter_user_id IS NULL AND chatter_login=login)
 UNION ALL
 SELECT m.* FROM public.membership_history_blocks b CROSS JOIN LATERAL unnest(b.items) m
 WHERE public.membership_login_hints(b.items) @> ARRAY[hashtext(login)] AND m.chatter_login=login
$$;
--> statement-breakpoint
CREATE FUNCTION guard_daily_membership_key() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
   PERFORM revision FROM public.membership_history_control FOR SHARE;
 END IF;
 IF EXISTS(SELECT FROM public.membership_history_blocks b CROSS JOIN LATERAL unnest(b.items) m
    WHERE b.context_id=NEW.context_id AND b.day=NEW.day AND m.subject_key=NEW.subject_key) THEN
   RAISE unique_violation USING MESSAGE='Membership day already archived';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER membership_history_guard BEFORE INSERT OR UPDATE OF context_id,subject_key,day
 ON membership_daily_summaries FOR EACH ROW EXECUTE FUNCTION guard_daily_membership_key();
--> statement-breakpoint
CREATE FUNCTION open_membership_history(target integer DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog,public SET jit=off AS $$
DECLARE targets bigint[]; originals public.membership_daily_summaries[]; moved integer; active boolean;
BEGIN
 IF target IS NULL THEN
   SELECT enabled INTO STRICT active FROM public.membership_history_control FOR UPDATE;
   IF active THEN RAISE EXCEPTION 'Disable membership packing before expanding'; END IF;
   SELECT array_agg(id) INTO targets FROM (SELECT id FROM public.membership_history_blocks ORDER BY id LIMIT 16) t;
 ELSE
   -- Newly queued context. Serialize against publication and privacy completion.
   PERFORM revision FROM public.membership_history_control FOR SHARE;
   PERFORM context_id FROM public.membership_rollup_queue WHERE context_id=target FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'Context is not queued'; END IF;
   SELECT array_agg(id) INTO targets FROM public.membership_history_blocks WHERE context_id=target;
 END IF;
 IF targets IS NULL THEN RETURN 0; END IF;
 SELECT array_agg(m) INTO originals FROM public.membership_history_blocks b
 CROSS JOIN LATERAL unnest(b.items) m WHERE b.id=ANY(targets);
 DELETE FROM public.membership_history_blocks WHERE id=ANY(targets);
 INSERT INTO public.membership_daily_summaries SELECT * FROM unnest(originals);
 GET DIAGNOSTICS moved=ROW_COUNT;
 IF moved<>cardinality(originals) THEN RAISE EXCEPTION 'Membership expansion mismatch'; END IF;
 IF target IS NULL THEN UPDATE public.membership_history_control SET after_context=NULL,revision=revision+1; END IF;
 RETURN moved;
END $$;
--> statement-breakpoint
-- The first late event queues its context in the same transaction. Reopen
-- before the existing rollup checks prior coverage and executes ON CONFLICT.
-- Ordinary queue updates never execute this trigger.
CREATE FUNCTION reopen_queued_membership() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM public.open_membership_history(NEW.context_id);
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER membership_history_reopen AFTER INSERT ON membership_rollup_queue
 FOR EACH ROW EXECUTE FUNCTION reopen_queued_membership();
--> statement-breakpoint
CREATE FUNCTION redact_archived_membership(login text) RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog,public SET jit=off AS $$
DECLARE b record; kept public.membership_daily_summaries[]; removed integer:=0;
BEGIN
 IF login IS NULL OR login='' THEN RETURN 0; END IF;
 PERFORM revision FROM public.membership_history_control FOR UPDATE;
 FOR b IN SELECT id,items FROM public.membership_history_blocks
   WHERE membership_login_hints(items) @> ARRAY[hashtext(login)] ORDER BY id FOR UPDATE
 LOOP
   SELECT array_agg(m) INTO kept FROM unnest(b.items) m WHERE m.chatter_login IS DISTINCT FROM login;
   IF cardinality(kept)=cardinality(b.items) THEN CONTINUE; END IF;
   removed:=removed+cardinality(b.items)-coalesce(cardinality(kept),0);
   IF kept IS NULL THEN DELETE FROM public.membership_history_blocks WHERE id=b.id;
   ELSE UPDATE public.membership_history_blocks SET items=kept WHERE id=b.id;
   END IF;
 END LOOP;
 RETURN removed;
END $$;
--> statement-breakpoint
CREATE FUNCTION pack_membership_history(context_limit integer, automatic boolean DEFAULT false)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog,public SET timezone='UTC' SET jit=off AS $$
DECLARE cursor_id integer; target integer; chunk record; block bigint; moved integer:=0;
 processed integer:=0; removed integer;
 cutoff timestamptz:=date_trunc('day',now())-interval '7 days';
BEGIN
 IF context_limit IS NULL OR context_limit NOT BETWEEN 1 AND 64 THEN RAISE EXCEPTION 'Invalid context limit'; END IF;
 BEGIN
   SELECT after_context INTO cursor_id FROM public.membership_history_control
     WHERE enabled AND (NOT automatic OR scheduled) FOR UPDATE NOWAIT;
   IF NOT FOUND THEN
     IF automatic THEN RETURN 0; END IF;
     RAISE EXCEPTION 'Membership history disabled';
   END IF;
   LOCK TABLE public.membership_daily_summaries IN SHARE ROW EXCLUSIVE MODE NOWAIT;
 EXCEPTION WHEN lock_not_available THEN RETURN -1;
 END;
 FOR target IN SELECT c.id FROM public.membership_event_contexts c
   JOIN public.stream_sessions s ON s.twitch_stream_id=c.twitch_stream_id
   WHERE c.id>coalesce(cursor_id,0) AND s.ended_at<cutoff
     AND NOT EXISTS(SELECT FROM public.membership_rollup_queue q WHERE q.context_id=c.id)
     AND NOT EXISTS(SELECT FROM public.membership_history_blocks b WHERE b.context_id=c.id)
   ORDER BY c.id LIMIT context_limit
 LOOP
   processed:=processed+1;
   cursor_id:=target;
   -- Bound the cost of synchronous re-opening for any single late event.
   FOR chunk IN
     WITH eligible AS MATERIALIZED (
       SELECT m AS item FROM public.membership_daily_summaries m WHERE m.context_id=target
         AND m.day<cutoff::date AND m.chatter_user_id IS NULL AND m.chatter_login<>''
         AND m.subject_key='login:'||lower(m.chatter_login) LIMIT 1025
     ), ranked AS (
       SELECT item,(row_number() OVER (PARTITION BY (item).day ORDER BY (item).subject_key)-1)/256 AS part
       FROM eligible WHERE (SELECT count(*) FROM eligible) BETWEEN 16 AND 1024
     )
     SELECT (item).day AS day,array_agg(item ORDER BY (item).subject_key) AS items
     FROM ranked GROUP BY 1,part
   LOOP
     INSERT INTO public.membership_history_blocks(context_id,day,items)
     VALUES(target,chunk.day,chunk.items) RETURNING id INTO block;
     IF (SELECT items FROM public.membership_history_blocks WHERE id=block) IS DISTINCT FROM chunk.items THEN
       RAISE EXCEPTION 'Membership block mismatch';
     END IF;
     DELETE FROM public.membership_daily_summaries d USING unnest(chunk.items) m
       WHERE d.context_id=target AND d.day=chunk.day AND d.subject_key=m.subject_key;
     GET DIAGNOSTICS removed=ROW_COUNT;
     IF removed<>cardinality(chunk.items) THEN RAISE EXCEPTION 'Membership transfer mismatch'; END IF;
     moved:=moved+removed;
   END LOOP;
   EXIT WHEN moved>=4096;
 END LOOP;
 IF processed<context_limit AND moved<4096 THEN cursor_id:=NULL; END IF;
 UPDATE public.membership_history_control SET after_context=cursor_id,revision=revision+1;
 RETURN moved;
END $$;
