import { parseArgs } from "node:util";
import { createPgPool } from "./index.js";

const { values } = parseArgs({ options: {
  database: { type: "string" },
  action: { type: "string", default: "status" },
  batches: { type: "string", default: "1" },
  apply: { type: "boolean" }
} });
const url = process.env.DATABASE_URL;
if (!url || !values.database || decodeURIComponent(new URL(url).pathname.slice(1)) !== values.database) {
  throw new Error("Pass --database with the exact database name");
}
const action = values.action;
if (!["status", "enable", "schedule", "disable", "pack", "unpack", "verify"].includes(action)) throw new Error("Invalid archive action");
if (!values.apply && !["status", "verify"].includes(action)) throw new Error("Pass --apply for archive changes");
const batches = Number(values.batches);
if (!Number.isInteger(batches) || batches < 1 || batches > 1000) throw new Error("Use 1–1000 batches per invocation");

const pool = createPgPool(url);
const client = await pool.connect();
let stop = false;
process.on("SIGINT", () => { stop = true; });
process.on("SIGTERM", () => { stop = true; });
try {
  await client.query("set lock_timeout='2s'");
  await client.query("set statement_timeout='30s'");
  if ((await client.query("select current_database() as name")).rows[0].name !== values.database) {
    throw new Error("Connected database does not match --database");
  }
  if (action === "enable" || action === "schedule" || action === "disable") {
    const result = await client.query("update chat_archive_control set enabled=$1, scheduled=$2 where singleton",
      [action !== "disable", action === "schedule"]);
    if (result.rowCount !== 1) throw new Error("Missing archive control row");
  } else if (action === "verify") {
    await client.query("begin isolation level repeatable read read only");
    await client.query("set local statement_timeout='30min'");
    const { rows: [result] } = await client.query(`
      select
        (select count(*) from chat_archive_entries)::text as archived,
        (select count(*) from chat_message_records)::text as live,
        exists(select from chat_archive_entries e join chat_message_records c using(twitch_message_id)) as duplicate,
        exists(select from chat_archive_blocks b left join (
          select block_id,count(*) as entries,count(distinct slot) as slots,max(slot) as last_slot from chat_archive_entries group by block_id
        ) e on e.block_id=b.id where e.entries is distinct from cardinality(b.badges)
          or e.slots<>e.entries or e.last_slot<>cardinality(b.badges) or array_position(b.badges,null) is not null
          or array_position(b.emotes,null) is not null) as invalid`);
    await client.query("commit");
    console.log(JSON.stringify(result));
    if (result.duplicate || result.invalid) throw new Error("Chat archive verification failed");
  } else if (action === "pack" || action === "unpack") {
    let total = 0;
    for (let batch = 1; batch <= batches && !stop; batch++) {
      const start = performance.now();
      // One autocommit per transfer. Interruptions never require a cursor.
      const { rows: [result] } = await client.query<{ moved: number }>(action === "pack"
        ? "select pack_chat_history(2048) as moved" : "select unpack_chat_history(16) as moved");
      const moved = result!.moved;
      total += moved;
      console.log(JSON.stringify({ action, batch, moved, total, ms: Math.round(performance.now() - start) }));
      if (moved === 0) break;
    }
  }
  const status = await client.query(`
    select enabled,scheduled,revision,pg_database_size(current_database())::text as database_bytes,
      pg_total_relation_size('chat_message_records')::text as live_bytes,
      (pg_total_relation_size('chat_archive_entries')+pg_total_relation_size('chat_archive_blocks')+pg_total_relation_size('chat_archive_control'))::text as archive_bytes
    from chat_archive_control where singleton`);
  if (status.rowCount !== 1) throw new Error("Missing archive control row");
  console.log(JSON.stringify(status.rows[0]));
} catch (error) {
  const code = error instanceof Error && "code" in error ? error.code : "verification or control failure";
  console.error("Chat archive operation stopped", { action, code });
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
