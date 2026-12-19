import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createPgPool } from "./index.js";

const { values } = parseArgs({ options: {
  database: { type: "string" },
  layout: { type: "string", default: "compact" },
  "membership-only": { type: "boolean", default: false },
  "daily-only": { type: "boolean", default: false },
  "streams-only": { type: "boolean", default: false },
  "chat-only": { type: "boolean", default: false },
  compare: { type: "string" }
} });
const scopes = {
  daily: values["daily-only"], streams: values["streams-only"], chat: values["chat-only"], membership: values["membership-only"]
};
const selected = Object.entries(scopes).filter(([, enabled]) => enabled);
if (selected.length > 1) throw new Error("Specify a single verification scope.");
const scope = selected[0]?.[0] ?? "all";
const connectionString = process.env.DATABASE_URL;
if (connectionString == null) throw new Error("DATABASE_URL is required.");
const databaseName = decodeURIComponent(new URL(connectionString).pathname.slice(1));
if (values.database !== databaseName) throw new Error("Pass --database with the exact target database name.");
if (values.layout !== "inline" && values.layout !== "compact" && values.layout !== "metadata") throw new Error("--layout must be inline, compact or metadata.");
type Fingerprint = { rows: string; hash1: string | null; hash2: string | null };
const expected = values.compare == null ? null : JSON.parse(await readFile(values.compare, "utf8")) as { fingerprints: Record<string, Fingerprint> };
const pool = createPgPool(connectionString);
const client = await pool.connect();
try {
  await client.query("begin isolation level repeatable read read only");
  await client.query("set local lock_timeout = '5s'");
  await client.query("set local statement_timeout = '30min'");
  await client.query("set local work_mem = '256MB'");
  await client.query("set local temp_file_limit = '2GB'");
  await client.query("set local time zone 'UTC'");
  // Array expansion is underestimated by the planner; avoid sorting millions of wire lines.
  await client.query("set local enable_mergejoin = off");
  const sizes = (await client.query(`select relname, pg_total_relation_size(relid)::text as total
    from pg_stat_user_tables order by relname`)).rows;
  const databaseBytes = (await client.query("select pg_database_size(current_database())::text as bytes")).rows[0].bytes as string;
  const fingerprints: Record<string, Fingerprint> = {};
  const metadata = (await client.query("select to_regprocedure('decode_compact_json(bytea)') is not null as compact")).rows[0].compact as boolean;
  const derivedKeys = (await client.query("select exists(select 1 from pg_attribute where attrelid='chat_membership_events'::regclass and attname='dedupe_key_storage' and not attisdropped) as enabled")).rows[0].enabled as boolean;
  const sharedContexts = (await client.query("select to_regclass('raw_irc_contexts') is not null as enabled")).rows[0].enabled as boolean;
  const compactKeys = new Set((await client.query<{table:string}>(`select c.relname as table from pg_class c join pg_attribute a on a.attrelid=c.oid
    where c.oid in ('chat_messages'::regclass,'stream_snapshots'::regclass,'stream_activity_buckets'::regclass)
    and a.attname='twitch_stream_id' and a.atttypid='bytea'::regtype`)).rows.map(r=>r.table));
  const history = (await client.query("select to_regclass('chat_history') is not null as enabled")).rows[0].enabled as boolean;
  const streams = (await client.query("select to_regclass('stream_snapshot_history') is not null as enabled")).rows[0].enabled as boolean;
  const daily = (await client.query("select to_regclass('membership_daily_history') is not null as enabled")).rows[0].enabled as boolean;
  const tables = scope === "daily" ? ["membership_daily_summaries"]
    : scope === "streams" ? ["stream_snapshots", "stream_activity_buckets"]
    : scope === "chat" ? ["chat_messages"] : scope === "membership" ? ["chat_membership_events"]
    : ["raw_irc_messages", "chat_messages", "chat_membership_events", "stream_snapshots", "stream_activity_buckets", "twitch_users", "stream_sessions"];
  if (values.layout === "metadata" && scope === "all") tables.push("raw_irc_payload_blocks");
  for (const table of tables) {
    const source = history && table === "chat_messages" ? "chat_history"
      : streams && table === "stream_snapshots" ? "stream_snapshot_history"
      : streams && table === "stream_activity_buckets" ? "stream_activity_history"
      : daily && table === "membership_daily_summaries" ? "membership_daily_history" : table;
    const compact = values.layout !== "inline";
    const raw = values.layout === "compact" && table === "raw_irc_messages";
    let row = "to_jsonb(r)";
    if (table === "twitch_users" || table === "stream_sessions") row = "to_jsonb(r)-'storage_key'";
    if (sharedContexts && table === "raw_irc_messages") row = "(to_jsonb(r)-'context_id') || jsonb_build_object('channel_login',c.channel_login,'bot_account_id',c.bot_account_id,'irc_connection_id',c.irc_connection_id)";
    if (raw) row = `(${row}-'payload_block_id'-'payload_position'-'unrelayed_source') || jsonb_build_object('raw_line',case when payload_block_id is null then raw_line else expanded.wire_line end)`;
    if (compact && table === "chat_messages") row = "to_jsonb(r) || jsonb_build_object('twitch_message_id',decode_chat_message_id(twitch_message_id),'reply_parent_message_id',decode_chat_message_id(reply_parent_message_id))";
    if (compact && table === "chat_membership_events") {
      const key = derivedKeys ? "read_membership_key(broadcaster_user_id,twitch_stream_id,event_type,chatter_login,event_at,dedupe_key_storage)" : "dedupe_key";
      row = `(to_jsonb(r)-'dedupe_key_storage') || jsonb_build_object('dedupe_key',translate(rtrim(encode(${key},'base64'),'='),'+/','-_'))`;
    }
    if (metadata && table === "raw_irc_messages") row = `(${row}) || jsonb_build_object('tags',decode_compact_json(tags),'parsed_command',decode_common_label(parsed_command,'PRIVMSG'))`;
    if (metadata && table === "chat_messages") row = `(${row}) || jsonb_build_object('badges',decode_compact_json(badges),'emotes',decode_compact_json(emotes))`;
    if (compactKeys.has(table) && table === "chat_messages") row = `(${row}) || jsonb_build_object('source',decode_common_label(source,'irc'),'message_type',decode_common_label(message_type,'privmsg'))`;
    if (compactKeys.has(table) && table === "stream_snapshots") row = `(${row}) || jsonb_build_object('tags',decode_compact_json(tags))`;
    if (compactKeys.has(table)) {
      const keys = table === "stream_activity_buckets" ? ["twitch_stream_id"] : ["broadcaster_user_id", "twitch_stream_id", ...(table === "chat_messages" ? ["chatter_user_id", "shared_chat_source_channel_id"] : [])];
      row = `(${row}) || jsonb_build_object(${keys.map(key => `'${key}',decode_external_key(${key})`).join(",")})`;
    }
    if (metadata && table === "chat_membership_events") row = `(${row}) || jsonb_build_object('source',decode_common_label(source,'irc_membership'))`;
    const join = (raw ? " left join expanded on expanded.id=r.payload_block_id and expanded.slot=r.payload_position" : "")
      + (sharedContexts && table === "raw_irc_messages" ? " left join raw_irc_contexts c on c.id=r.context_id" : "");
    const cache = raw ? ", payload_block_id is not null and (expanded.wire_line is null or unrelayed_source is distinct from (expanded.wire_line like '@%' and split_part(expanded.wire_line, ' ', 1) !~ '(?:^@|;)source-room-id=[^;]+')) as cache_mismatch" : "";
    const check = raw ? ", count(*) filter(where cache_mismatch)::text as cache_errors" : "";
    const aggregate = `select count(*)::text as rows,
      sum(('x'||substr(hash,1,16))::bit(64)::bigint::numeric)::text as hash1,
      sum(('x'||substr(hash,17,16))::bit(64)::bigint::numeric)::text as hash2${check} from hashes`;
    let checked: Fingerprint & { cache_errors?: string };
    if (raw) {
      // A whole-archive expansion can exceed the free space needed by the
      // migration itself. Keyset batches bound both rows and expanded slots.
      type RawCursor = { received_at: string; id: string };
      let cursor: RawCursor | null = null;
      let rows = 0n, hash1 = 0n, hash2 = 0n, cacheErrors = 0n;
      for (;;) {
        const batch: Fingerprint & { cache_errors: string; cursor: RawCursor | null } = (await client.query(`with selected as materialized (
          select * from raw_irc_messages
          where $1::timestamptz is null or (received_at,id)>($1::timestamptz,$2::uuid)
          order by received_at,id limit 25000
        ), needed as materialized (
          select distinct payload_block_id,payload_position from selected where payload_block_id is not null
        ), expanded as materialized (
          select b.id,payload.slot,payload.wire_line from raw_irc_payload_blocks b
          join (select distinct payload_block_id from needed) blocks on blocks.payload_block_id=b.id
          cross join lateral unnest(b.lines) with ordinality as payload(wire_line,slot)
          join needed n on n.payload_block_id=b.id and n.payload_position=payload.slot
        ), hashes as materialized (
          select md5((${row})::text) as hash${cache} from selected r${join}
        ) select totals.*, (select json_build_object('received_at',received_at::text,'id',id)
          from selected order by received_at desc,id desc limit 1) as cursor
        from (${aggregate}) totals`, [cursor?.received_at ?? null, cursor?.id ?? null])).rows[0];
        if (batch.rows === "0") break;
        rows += BigInt(batch.rows); hash1 += BigInt(batch.hash1!); hash2 += BigInt(batch.hash2!);
        cacheErrors += BigInt(batch.cache_errors); cursor = batch.cursor;
        if (cursor == null) throw new Error("Missing raw verification cursor.");
        if (rows % 1000000n === 0n) console.error(`Verified raw payload batch: ${rows} rows`);
      }
      checked = { rows: String(rows), hash1: rows === 0n ? null : String(hash1),
        hash2: rows === 0n ? null : String(hash2), cache_errors: String(cacheErrors) };
    } else {
      checked = (await client.query(`with hashes as materialized (
        select md5((${row})::text) as hash${cache} from ${source} r${join}
      ) ${aggregate}`)).rows[0];
    }
    if (raw) {
      if (checked.cache_errors !== "0") throw new Error("Raw payloads or source-attribution cache differ.");
      delete checked.cache_errors;
    }
    fingerprints[table] = checked;
    console.error(`Verified ${table}: ${checked.rows} rows`);
  }
  await client.query("commit");
  const matchesBaseline = expected == null ? null : Object.entries(fingerprints).every(([table, actual]) =>
    actual.rows === expected.fingerprints[table]?.rows && actual.hash1 === expected.fingerprints[table]?.hash1 && actual.hash2 === expected.fingerprints[table]?.hash2);
  console.log(JSON.stringify({ databaseName, layout: values.layout, scope, databaseBytes, sizes, fingerprints, matchesBaseline }, null, 2));
  if (matchesBaseline === false) throw new Error("Canonical row fingerprints differ from the baseline.");
} finally {
  await client.query("rollback");
  client.release();
  await pool.end();
}
