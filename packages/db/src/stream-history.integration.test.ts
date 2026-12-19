import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "./index.js";

const url = process.env.TEST_DATABASE_URL;
if (url && !new URL(url).pathname.includes("test")) throw new Error("A dedicated test database is required");
const database = url ? createDb(url) : null;

describe.skipIf(!database)("Closed stream storage", () => {
  if (!database) return;
  const { pool } = database;
  const reset = "update stream_history_control set enabled=false, scheduled=false, after_stream=null";
  const history = async () => (await pool.query(`
    select 'viewers',to_jsonb(m)::text from stream_snapshot_history m
    union all select 'activity',to_jsonb(m)::text from stream_activity_history m order by 1,2`)).rows;
  beforeEach(async () => {
    await pool.query(`${reset}; truncate twitch_users cascade;
      insert into twitch_users(twitch_user_id,login) values ('channel','channel');
      insert into stream_sessions(twitch_stream_id,broadcaster_user_id,started_at,ended_at)
      values ('0003','channel','2020-05-01','2020-05-02'),('open','channel','2020-05-01',null),
        ('new','channel',now()-interval '2 hours',now());
      insert into stream_snapshots(id,twitch_stream_id,broadcaster_user_id,observed_at,viewer_count,source_run_id,title)
      select md5(k||n)::uuid,encode_external_key(k),encode_external_key('channel'),
        '2020-05-01 11:00:00.123456Z'::timestamptz+(n/2)*interval '1 microsecond',
        case when n%3<>0 then n end,case when n%5<>0 then gen_random_uuid() end,case when n=1 then 'Change' end
      from unnest(array['0003','open','new'])k,generate_series(1,270)n;
      update stream_snapshot_records set updated_at='2020-05-01 14:01:02.345678Z';
      insert into stream_activity_buckets(twitch_stream_id,bucket_start,bucket_minutes,viewer_count_avg,event_counts)
      select storage_key,'2020-05-01 01:00:00.123456Z'::timestamptz+n*interval '1 minute',r,n,'{"topic":3}'
      from stream_sessions,generate_series(1,135)n,unnest(array[1,5])r`);
  });
  afterEach(async () => { await pool.query(reset); });
  afterAll(async () => { await pool.end(); });

  it("reverses bounded transfers including tied microseconds, metadata, nulls and multiple resolutions", async () => {
    const before = await history();
    for (const kind of ["viewers", "activity"]) {
      const transfer = `select pack_stream_history('${kind}',64,true) n`;
      expect((await pool.query(transfer)).rows[0].n).toBe(0);
      await pool.query("update stream_history_control set enabled=true,scheduled=true where kind=$1", [kind]);
      const client = await pool.connect();
      try {
        await client.query("begin");
        expect((await client.query(transfer)).rows[0].n).toBe(256);
        expect(await history()).toEqual(before);
        await client.query("rollback");
      } finally { client.release(); }
      expect((await pool.query(transfer)).rows[0].n).toBe(256);
      expect((await pool.query(transfer)).rows[0].n).toBe(kind === "viewers" ? 12 : 14);
      expect((await pool.query(transfer)).rows[0].n).toBe(0);
      expect(await history()).toEqual(before);
    }
    const live = await pool.query(`select title,observed_at=(select max(observed_at) from stream_snapshot_history) latest
      from stream_snapshots where twitch_stream_id=encode_external_key('0003') order by observed_at`);
    expect(live.rows).toEqual([{ title: "Change", latest: false }, { title: null, latest: true }]);
    expect((await pool.query(`select count(*)::int n from viewer_samples_since('2020-05-01 11:00:00.123590Z')`)).rows[0].n).toBe(9);
    await pool.query(reset);
    for (const kind of ["viewers", "activity"]) {
      expect((await pool.query("select open_stream_history($1) n", [kind])).rows[0].n).toBe(kind === "viewers" ? 268 : 270);
      expect((await pool.query("select open_stream_history($1) n", [kind])).rows[0].n).toBe(0);
    }
    expect(await history()).toEqual(before);
  });

  it("protects archived keys, admits colliding suffixes and late arrivals, and yields to writers", async () => {
    await pool.query("update stream_history_control set enabled=true");
    const writer = await pool.connect();
    try {
      await writer.query("begin");
      await writer.query("lock table stream_snapshot_records in row exclusive mode");
      expect((await pool.query("select pack_stream_history('viewers',64) n")).rows[0].n).toBe(-1);
      await writer.query("rollback");
    } finally { writer.release(); }
    await pool.query("select pack_stream_history('viewers',64),pack_stream_history('activity',64)");
    const insert = `insert into stream_snapshots(id,twitch_stream_id,broadcaster_user_id,observed_at)
      select $1::uuid,encode_external_key('0003'),encode_external_key('channel'),'2020-05-01'`;
    const id = (await pool.query("select ids[1] as id from viewer_history_blocks limit 1")).rows[0].id as string;
    await expect(pool.query(insert, [id])).rejects.toMatchObject({ code: "23505" });
    await pool.query(insert, [(id.startsWith("1") ? "2" : "1") + id.slice(1)]);
    await expect(pool.query(`insert into stream_activity_buckets select (items[1]).* from activity_history_blocks limit 1`))
      .rejects.toMatchObject({ code: "23505" });
    await pool.query(`insert into stream_activity_buckets(twitch_stream_id,bucket_start,bucket_minutes)
      values (encode_external_key('0003'),'2020-05-01 01:01:01Z',5)`);
    const before = await history();
    await pool.query("select open_stream_history('activity',5,'2020-05-01')");
    expect((await pool.query("select distinct bucket_minutes from activity_history_blocks")).rows).toEqual([{ bucket_minutes: 1 }]);
    expect(await history()).toEqual(before);
  });
});
