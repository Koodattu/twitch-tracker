-- Separate future wire blocks by eligibility for the existing expiry jobs.
-- Keep the same one-day horizon, 256-line format and 2560-row work budget.
CREATE TABLE wire_compaction_control (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 grouped boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
INSERT INTO wire_compaction_control DEFAULT VALUES;
--> statement-breakpoint
CREATE FUNCTION compact_raw_irc_window(before_time timestamptz)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog,public SET jit=off AS $$
DECLARE chunk record; new_block_id bigint; changed integer; total integer:=0;
BEGIN
 IF NOT EXISTS(SELECT FROM public.wire_compaction_control WHERE singleton AND grouped) THEN
   FOR batch IN 1..10 LOOP
     changed:=public.compact_raw_irc_batch(before_time,256);
     total:=total+changed;
     EXIT WHEN changed=0;
   END LOOP;
   RETURN total;
 END IF;
 FOR chunk IN
   WITH locked AS MATERIALIZED (
     SELECT id,raw_line,received_at,
       CASE WHEN parsed_command IN ('!JOIN','!PART') THEN 1
            WHEN parsed_command='' AND processing_status='processed' THEN 2 ELSE 3 END AS cohort
     FROM public.raw_irc_records
     WHERE payload_block_id IS NULL AND raw_line<>'' AND received_at<before_time
     ORDER BY received_at,id LIMIT 2560 FOR UPDATE SKIP LOCKED
   ), ranked AS (
     SELECT *, (row_number() OVER (PARTITION BY cohort ORDER BY received_at,id)-1)/256 AS part FROM locked
   )
   SELECT array_agg(id ORDER BY received_at,id) AS ids,array_agg(raw_line ORDER BY received_at,id) AS lines
   FROM ranked GROUP BY cohort,part ORDER BY cohort,part
 LOOP
   INSERT INTO public.raw_irc_payload_blocks(lines) VALUES(chunk.lines) RETURNING id INTO new_block_id;
   IF (SELECT lines FROM public.raw_irc_payload_blocks WHERE id=new_block_id) IS DISTINCT FROM chunk.lines THEN
     RAISE EXCEPTION 'Raw IRC compaction changed the wire lines';
   END IF;
   UPDATE public.raw_irc_records r SET payload_block_id=new_block_id,payload_position=location.slot::smallint,
     unrelayed_source=r.raw_line LIKE '@%' AND split_part(r.raw_line,' ',1) !~ '(?:^@|;)source-room-id=[^;]+',
     raw_line=''
   FROM unnest(chunk.ids) WITH ORDINALITY AS location(id,slot) WHERE r.id=location.id;
   GET DIAGNOSTICS changed=ROW_COUNT;
   IF changed<>cardinality(chunk.ids) THEN RAISE EXCEPTION 'IRC compaction changed the row count'; END IF;
   total:=total+changed;
 END LOOP;
 RETURN total;
END $$;
