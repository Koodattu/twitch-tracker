import { parseArgs } from "node:util";
import { createPgPool } from "./index.js";

const { values } = parseArgs({ options: {
  database: { type: "string" },
  kind: { type: "string" },
  action: { type: "string", default: "status" },
  batches: { type: "string", default: "1" },
  apply: { type: "boolean" }
} });
const url = process.env.DATABASE_URL;
if (!url || !values.database || decodeURIComponent(new URL(url).pathname.slice(1)) !== values.database) {
  throw new Error("Pass --database with the exact database name");
}
const { action, kind } = values;
if (kind !== "viewers" && kind !== "activity" && kind !== "membership") throw new Error("Specify --kind viewers, activity or membership");
if (!["status", "enable", "schedule", "disable", "pack", "unpack", "verify"].includes(action)) throw new Error("Invalid action");
if (!values.apply && !["status", "verify"].includes(action)) throw new Error("Pass --apply for changes");
const batches = Number(values.batches);
if (!Number.isInteger(batches) || batches < 1 || batches > 1000) throw new Error("Use 1–1000 batches per invocation");

const viewers = kind === "viewers";
const membership = kind === "membership";
const control = membership ? "membership_history_control" : "stream_history_control";
const cursor = membership ? "after_context" : "after_stream";
const live = membership ? "membership_daily_summaries" : viewers ? "stream_snapshot_records" : "stream_activity_buckets";
const blocks = membership ? "membership_history_blocks" : viewers ? "viewer_history_blocks" : "activity_history_blocks";
const pool = createPgPool(url);
const client = await pool.connect();
let stop = false;
process.on("SIGINT", () => { stop = true; });
process.on("SIGTERM", () => { stop = true; });
try {
  await client.query("set lock_timeout='2s'");
  await client.query("set statement_timeout='10s'");
  if ((await client.query("select current_database() as name")).rows[0].name !== values.database) {
    throw new Error("Connected database does not match --database");
  }
  if (action === "enable" || action === "schedule" || action === "disable") {
    const result = await client.query(`update ${control} set enabled=$2, scheduled=$3,
      ${cursor}=case when $2 then ${cursor} end where kind=$1`,
    [kind, action !== "disable", action === "schedule"]);
    if (result.rowCount !== 1) throw new Error("Missing control row");
  } else if (action === "verify") {
    await client.query("begin isolation level repeatable read read only");
    await client.query("set local statement_timeout='30min'");
    const { rows: [result] } = await client.query(membership ? `
      select exists(select from membership_daily_history group by context_id,subject_key,day having count(*)>1) as duplicate,
        exists(select from membership_history_blocks b cross join lateral unnest(b.items) m
          where m.context_id is distinct from b.context_id or m.day is distinct from b.day
            or m.chatter_user_id is not null or m.chatter_login is null or m.subject_key is distinct from 'login:'||lower(m.chatter_login)
            or exists(select from membership_rollup_queue q where q.context_id=b.context_id)) as invalid`
      : viewers ? `
      select exists(select from stream_snapshot_history group by id having count(*)>1) as duplicate,
        exists(select from viewer_history_blocks b where array_position(ids,null) is not null
          or array_position(observed,null) is not null or last_at is distinct from (select max(t) from unnest(b.observed)t)) as invalid`
      : `select exists(select from stream_activity_history group by twitch_stream_id,bucket_start,bucket_minutes having count(*)>1) as duplicate,
        exists(select from activity_history_blocks b where
          exists(select from unnest(b.items) a where a.twitch_stream_id is distinct from b.twitch_stream_id
            or a.bucket_minutes is distinct from b.bucket_minutes or a.bucket_start is null)
          or first_at is distinct from (select min(bucket_start) from unnest(b.items))
          or last_at is distinct from (select max(bucket_start) from unnest(b.items))) as invalid`);
    await client.query("commit");
    console.log(JSON.stringify(result));
    if (result.duplicate || result.invalid) throw new Error("Stream history verification failed");
  } else if (action === "pack" || action === "unpack") {
    let total = 0;
    for (let batch = 1; batch <= batches && !stop; batch++) {
      const start = performance.now();
      const { rows: [result] } = membership
        ? await client.query(action === "pack" ? "select pack_membership_history(64) as moved" : "select open_membership_history() as moved")
        : await client.query(action === "pack" ? "select pack_stream_history($1,64) as moved" : "select open_stream_history($1) as moved", [kind]);
      const moved = result.moved as number;
      if (moved < 0) {
        console.error("Writer busy. Retry this batch later.");
        process.exitCode = 2;
        break;
      }
      total += moved;
      // A stream with no eligible records still advances the cursor.
      const done = action === "unpack" ? moved === 0 : (await client.query(
        `select ${cursor} is null as done from ${control} where kind=$1`, [kind])).rows[0].done;
      console.log(JSON.stringify({ kind, action, batch, moved, total, done, ms: Math.round(performance.now() - start) }));
      if (done) break;
    }
  }
  const status = await client.query(`select kind,enabled,scheduled,revision,${cursor} is null as at_start,
    pg_total_relation_size('${live}')::text as live_bytes,pg_total_relation_size('${blocks}')::text as archive_bytes,
    exists(select from ${blocks}) as has_blocks from ${control} where kind=$1`, [kind]);
  if (status.rowCount !== 1) throw new Error("Missing control row");
  console.log(JSON.stringify(status.rows[0]));
} catch (error) {
  const code = error instanceof Error && "code" in error ? error.code : "verification or control failure";
  console.error("Stream history operation stopped", { kind, action, code });
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
