import { loadConfig } from "@twitch-tracker/config";
import { createDb } from "@twitch-tracker/db";
import { DisabledHelixAdapter } from "@twitch-tracker/twitch";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runMaintenanceLoop } from "./maintenance.js";
import { runAggregationLoop } from "./aggregation.js";

vi.mock("./common.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./common.js")>(),
  startIntervalLoop: async (input: { run: () => Promise<unknown> }) => { await input.run(); }
}));

const url = process.env.TEST_DATABASE_URL;
if (url && !new URL(url).pathname.toLowerCase().includes("test")) throw new Error("A dedicated test database is required");
const database = url ? createDb(url) : null;

describe.skipIf(!database)("Scheduled storage maintenance", () => {
  if (!database) return;
  const { db, pool } = database;
  afterAll(async () => { await pool.end(); });

  it("runs each archive independently and still packs raw wire with the switch off", async () => {
    const context = {
      config: loadConfig({ DATABASE_URL: url, SESSION_SECRET: "s".repeat(48) }),
      db, rest: new DisabledHelixAdapter(), workerName: "test-worker", abortSignal: new AbortController().signal
    };
    const counts = async () => (await pool.query(`select
      (select count(*)::int from viewer_history_blocks) viewers,
      (select count(*)::int from activity_history_blocks) activity,
      (select count(*)::int from membership_history_blocks) membership,
      (select count(*)::int from raw_irc_records where payload_block_id is not null) wire`)).rows[0];
    const reset = `update stream_history_control set enabled=false,scheduled=false,after_stream=null;
      update membership_history_control set enabled=false,scheduled=false,after_context=null;
      update wire_compaction_control set grouped=false`;
    try {
      await pool.query(`${reset}; truncate twitch_users,raw_irc_records cascade;
        insert into twitch_users(twitch_user_id,login) values ('channel','channel');
        insert into stream_sessions(twitch_stream_id,broadcaster_user_id,started_at,ended_at)
          values ('stream','channel','2020-05-01','2020-05-02');
        insert into stream_snapshots(twitch_stream_id,broadcaster_user_id,observed_at,viewer_count)
          select encode_external_key('stream'),encode_external_key('channel'),'2020-05-01',n from generate_series(1,10)n;
        insert into stream_activity_buckets(twitch_stream_id,bucket_start,bucket_minutes)
          values (encode_external_key('stream'),'2020-05-01',5);
        insert into membership_daily_summaries(context_id,subject_key,day,chatter_login)
          select get_membership_context('channel','stream'),'login:user'||n,'2020-05-01','user'||n from generate_series(1,20)n;
        insert into raw_irc_records(raw_line,parsed_command,received_at) values ('line','!NOTICE','2020-05-01');
        update stream_history_control set enabled=true,scheduled=kind='viewers'`);
      await runMaintenanceLoop(context);
      expect(await counts()).toEqual({ viewers: 1, activity: 0, membership: 0, wire: 1 });
      await pool.query(`update stream_history_control set scheduled=true;
        update membership_history_control set enabled=true,scheduled=true;
        update wire_compaction_control set grouped=true;
        insert into raw_irc_records(raw_line,parsed_command,received_at) values ('next','!NOTICE','2020-05-02')`);
      await runMaintenanceLoop(context);
      expect(await counts()).toEqual({ viewers: 1, activity: 0, membership: 1, wire: 2 });
      await runAggregationLoop(context);
      await runMaintenanceLoop(context);
      await runAggregationLoop(context);
      expect(await counts()).toEqual({ viewers: 1, activity: 1, membership: 1, wire: 2 });
    } finally { await pool.query(reset); }
  });
});
