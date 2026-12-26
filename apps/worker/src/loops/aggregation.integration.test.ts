import { loadConfig } from "@twitch-tracker/config";
import { createDb, type DbClient } from "@twitch-tracker/db";
import { DisabledHelixAdapter } from "@twitch-tracker/twitch";
import { sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runAggregationLoop } from "./aggregation.js";

const loop = vi.hoisted(() => ({ run: null as (() => Promise<unknown>) | null }));
vi.mock("./common.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./common.js")>(),
  startIntervalLoop: async (input: { run: () => Promise<unknown> }) => { loop.run = input.run; await input.run(); }
}));

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (testDatabaseUrl != null && !new URL(testDatabaseUrl).pathname.toLowerCase().includes("test")) {
  throw new Error("TEST_DATABASE_URL must name a dedicated test database.");
}
const database = testDatabaseUrl == null ? null : createDb(testDatabaseUrl);

describe.skipIf(database == null)("Aggregation boundaries with PostgreSQL", () => {
  if (database == null) return;
  const { db, pool } = database;
  beforeEach(async () => { await pool.query("truncate table twitch_users, ingestion_runs cascade"); });
  afterAll(async () => { await pool.end(); });

  it("reopens archived resolutions for a repair and keeps unrelated bucket fields", async () => {
    await db.transaction(async tx => {
      await tx.execute(sql`insert into twitch_users(twitch_user_id,login) values ('channel','channel')`);
      await tx.execute(sql`insert into stream_sessions(twitch_stream_id,broadcaster_user_id,started_at,ended_at)
        values ('stream','channel','2020-05-01','2020-05-02')`);
      await tx.execute(sql`insert into stream_snapshots(twitch_stream_id,broadcaster_user_id,observed_at,viewer_count)
        select encode_external_key('stream'),encode_external_key('channel'),
          '2020-05-01'::timestamptz+n*interval '1 second',n from generate_series(1,11)n`);
      await tx.execute(sql`insert into stream_activity_buckets(twitch_stream_id,bucket_start,bucket_minutes,join_count,event_counts,created_at)
        values (encode_external_key('stream'),'2020-05-01',15,8,'{"original":1}','2020-05-03')`);
      await tx.execute(sql`update stream_history_control set enabled=true,after_stream=null`);
      const packed = await tx.execute(sql`select pack_stream_history('viewers',32) v,pack_stream_history('activity',32) a`);
      expect(packed.rows).toEqual([{ v: 10, a: 1 }]);
      await runAggregationLoop({
        config: loadConfig({ DATABASE_URL: testDatabaseUrl, SESSION_SECRET: "s".repeat(48), AGGREGATION_BUCKET_MINUTES: "5" }),
        db: tx as unknown as DbClient, rest: new DisabledHelixAdapter(), workerName: "test-worker",
        abortSignal: new AbortController().signal
      });
      const result = await tx.execute(sql`select bucket_minutes,viewer_count_avg,join_count,event_counts,created_at='2020-05-03' original
        from stream_activity_history order by bucket_minutes`);
      expect(result.rows).toEqual([
        expect.objectContaining({ bucket_minutes: 5, viewer_count_avg: 6 }),
        { bucket_minutes: 15, viewer_count_avg: 6, join_count: 8, event_counts: { original: 1 }, original: true }
      ]);
      expect((await tx.execute(sql`select viewer_count_avg from channel_daily_stats`)).rows).toEqual([{ viewer_count_avg: 6 }]);
      await tx.execute(sql`update stream_history_control set enabled=false,after_stream=null`);
    });
  });

  it("updates recent chat every run and recounts the full lookback hourly", async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`insert into ingestion_runs (job_type, status) values ('aggregation-boundary-repair-v1', 'succeeded')`);
      await tx.execute(sql`insert into twitch_users (twitch_user_id, login) values ('channel', 'channel')`);
      await tx.execute(sql`insert into stream_sessions (twitch_stream_id, broadcaster_user_id, started_at) values ('stream', 'channel', now() - interval '30 hours')`);
      const chat = (id: number, hoursAgo: number) => tx.execute(sql`
        insert into chat_messages (twitch_message_id, broadcaster_user_id, twitch_stream_id, received_at, sent_at)
        values (encode_chat_message_id(${`00000000-0000-4000-8000-00000000000${id}`}), encode_external_key('channel'), encode_external_key('stream'),
          now() - make_interval(hours => ${hoursAgo}), now() - make_interval(hours => ${hoursAgo}))`);
      const counted = async () => (await tx.execute<{ n: number }>(sql`select coalesce(sum(message_count), 0)::int n from stream_activity_buckets`)).rows[0]!.n;
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        await chat(1, 24);
        await runAggregationLoop({
          config: loadConfig({ DATABASE_URL: testDatabaseUrl, SESSION_SECRET: "s".repeat(48), AGGREGATION_LOOKBACK_HOURS: "48" }),
          db: tx as unknown as DbClient, rest: new DisabledHelixAdapter(), workerName: "test-worker", abortSignal: new AbortController().signal
        });
        expect(await counted()).toBe(1);
        await chat(2, 1);
        await chat(3, 20);
        clock.mockReturnValue(now + 5 * 60_000);
        expect(await loop.run!()).toMatchObject({ lookbackHours: 2 });
        expect(await counted()).toBe(2);
        clock.mockReturnValue(now + 60 * 60_000);
        expect(await loop.run!()).toMatchObject({ lookbackHours: 48 });
        expect(await counted()).toBe(3);
      } finally { clock.mockRestore(); }
    });
  });

  it.each([
    { name: "keeps complete buckets and UTC days at the rolling cutoff", hours: 48, repaired: true },
    { name: "repairs historical aggregates beyond the rolling window once", hours: 96, repaired: false }
  ])("$name", async ({ hours, repaired }) => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local time zone 'Pacific/Honolulu'`);
      await tx.execute(sql`
        create temporary table fixture_times on commit drop as
        select date_bin(interval '5 minutes', now() - make_interval(hours => ${hours}), timestamptz '1970-01-01') as bucket,
          date_trunc('day', now() - make_interval(hours => ${hours}), 'UTC') as day
      `);
      await tx.execute(sql`insert into twitch_users (twitch_user_id, login) values ('channel', 'channel'), ('chatter', 'chatter')`);
      await tx.execute(sql`
        insert into stream_sessions (twitch_stream_id, broadcaster_user_id, started_at, ended_at, last_seen_live_at)
        select 'stream', 'channel', bucket, bucket + interval '5 minutes', bucket + interval '5 minutes' from fixture_times
        union all select 'early-stream', 'channel', day, day + interval '1 minute', day + interval '1 minute' from fixture_times
      `);
      await tx.execute(sql`
        insert into chat_messages (twitch_message_id, broadcaster_user_id, twitch_stream_id, chatter_user_id, received_at, sent_at)
        select encode_chat_message_id('00000000-0000-4000-8000-000000000001'), encode_external_key('channel'), encode_external_key('stream'), encode_external_key('chatter'), bucket, bucket from fixture_times
        union all select encode_chat_message_id('00000000-0000-4000-8000-000000000002'), encode_external_key('channel'), encode_external_key('stream'), encode_external_key('chatter'), bucket + interval '5 minutes' - interval '1 microsecond', bucket + interval '5 minutes' - interval '1 microsecond' from fixture_times
        union all select encode_chat_message_id('00000000-0000-4000-8000-000000000003'), encode_external_key('channel'), encode_external_key('early-stream'), encode_external_key('chatter'), day, day from fixture_times
      `);
      await tx.execute(sql`
        insert into stream_snapshots (twitch_stream_id, broadcaster_user_id, observed_at, viewer_count)
        select encode_external_key('stream'), encode_external_key('channel'), bucket, 200 from fixture_times
        union all select encode_external_key('stream'), encode_external_key('channel'), bucket + interval '5 minutes' - interval '1 microsecond', 100 from fixture_times
        union all select encode_external_key('early-stream'), encode_external_key('channel'), day, 300 from fixture_times
      `);
      await tx.execute(sql`
        insert into chat_membership_events (broadcaster_user_id, twitch_stream_id, chatter_user_id, event_type, event_at, received_at, dedupe_key_storage)
        select 'channel', 'stream', 'chatter', 'join'::chat_membership_event_type, bucket, bucket, decode(repeat('01',32),'hex') from fixture_times
        union all select 'channel', 'stream', 'chatter', 'part'::chat_membership_event_type, bucket + interval '5 minutes' - interval '1 microsecond', bucket + interval '5 minutes' - interval '1 microsecond', decode(repeat('02',32),'hex') from fixture_times
      `);
      await tx.execute(sql`
        insert into channel_events (broadcaster_user_id, twitch_stream_id, event_type, occurred_at, source)
        select 'channel', 'stream', 'test.event', bucket, 'test' from fixture_times
        union all select 'channel', 'stream', 'test.event', bucket + interval '5 minutes' - interval '1 microsecond', 'test' from fixture_times
      `);
      if (repaired) {
        await tx.execute(sql`insert into ingestion_runs (job_type, status) values ('aggregation-boundary-repair-v1', 'succeeded')`);
      } else {
        await tx.execute(sql`
          insert into stream_activity_buckets (twitch_stream_id, bucket_start, bucket_minutes, message_count)
          select encode_external_key('stream'), bucket, 5, 1 from fixture_times
        `);
      }
      const context = {
        config: loadConfig({ DATABASE_URL: testDatabaseUrl, SESSION_SECRET: "s".repeat(48), AGGREGATION_LOOKBACK_HOURS: "48" }),
        db: tx as unknown as DbClient, rest: new DisabledHelixAdapter(), workerName: "test-worker",
        abortSignal: new AbortController().signal
      };
      await runAggregationLoop(context);
      const stream = await tx.execute(sql`select * from stream_activity_buckets where twitch_stream_id = encode_external_key('stream') and bucket_minutes = 5`);
      expect(stream.rows).toHaveLength(1);
      expect(stream.rows[0]).toMatchObject({
        message_count: 2, active_chatter_count: 1, join_count: 1, part_count: 1,
        viewer_count_min: 100, viewer_count_max: 200, viewer_count_avg: 150,
        event_counts: { "test.event": 2 }
      });
      const channel = await tx.execute(sql`select * from channel_daily_stats where broadcaster_user_id = 'channel'`);
      expect(channel.rows).toHaveLength(1);
      expect(channel.rows[0]).toMatchObject({ stream_count: 2, live_seconds: 360, message_count: 3, viewer_count_max: 300, viewer_count_avg: 200 });
      const daily = await tx.execute(sql`select * from chatter_daily_stats`);
      expect(daily.rows).toHaveLength(1);
      expect(daily.rows[0]).toMatchObject({ message_count: 3, channels_active: 1, active_minutes: 3 });

      await runAggregationLoop(context);
      const runs = await tx.execute(sql`select count(*)::int as count from ingestion_runs where job_type = 'aggregation-boundary-repair-v1' and status = 'succeeded'`);
      expect(runs.rows[0]).toMatchObject({ count: 1 });
    });
  });
});
