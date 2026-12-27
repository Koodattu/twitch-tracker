import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { chatMessages, claimCommunityBuild, createDb, publishCommunityMap, streamActivityBuckets, streamSessions, streamSnapshots, subjectPrivacyStates, twitchUsers } from "@twitch-tracker/db";
import { loadConfig } from "@twitch-tracker/config";
import { addDays, finnishDay, finnishDayStart, type CategoryInsights, type ChannelInsights, type SceneInsights } from "@twitch-tracker/shared";
import { createApiApp } from "./routes.js";

const url = process.env.TEST_DATABASE_URL;
if (url != null && !new URL(url).pathname.toLowerCase().includes("test")) throw new Error("TEST_DATABASE_URL must name a dedicated test database.");
const database = url == null ? null : createDb(url);

describe.skipIf(database == null)("Statistics with PostgreSQL", () => {
  if (database == null) return;
  const { db, pool } = database;
  const config = { ...loadConfig({ DATABASE_URL: url, SESSION_SECRET: "s".repeat(48) }), APP_MODE: "production" as const };
  const day = addDays(finnishDay(), -3);
  const start = finnishDayStart(day).getTime();
  const at = (hour: number) => new Date(start + hour * 3_600_000);
  let app: ReturnType<typeof createApiApp>;

  const read = async <T>(path: string) => {
    const response = await app.request(path);
    return { status: response.status, data: ((await response.json()) as { data: T }).data };
  };

  beforeEach(async () => {
    app = createApiApp({ config, db });
    await pool.query("truncate table community_map_state, community_map_snapshots, job_locks, twitch_users cascade");
    await pool.query("insert into community_map_state (id) values ('current')");
    await db.insert(twitchUsers).values(["big", "small", "hidden", "fan", "regular", "streamelements", "secret"].map((name) => ({ twitchUserId: name, login: name })));
    await db.insert(subjectPrivacyStates).values([{ twitchUserId: "hidden", publicProfileHidden: true }, { twitchUserId: "secret", trackingOptedOut: true }]);
    await db.insert(streamSessions).values([["big", 100, "1", "Chess"], ["small", 10, "2", "Art"], ["hidden", 500, "1", "Chess"]].map(([id, , category, name]) => ({
      twitchStreamId: `stream-${id}`, broadcasterUserId: String(id), startedAt: at(18), endedAt: at(20), firstSeenAt: at(18), lastSeenLiveAt: at(20),
      isFinnishEligible: true, latestCategoryId: String(category), latestCategoryName: String(name)
    })));
    await db.insert(streamActivityBuckets).values([["big", 100], ["small", 10], ["hidden", 500]].flatMap(([id, viewers]) => [18, 18.5, 19].map((hour) => ({
      twitchStreamId: `stream-${id}`, bucketStart: at(hour), bucketMinutes: 5, viewerCountAvg: Number(viewers), viewerCountMax: Number(viewers)
    }))));
    // The small channel changed category for its second hour.
    await db.insert(streamSnapshots).values([[18, "1", "Chess"], [19, "2", "Art"]].map(([hour, id, name]) => ({
      twitchStreamId: "stream-small", broadcasterUserId: "small", observedAt: at(Number(hour)), title: "Title", viewerCount: 10, categoryId: String(id), categoryName: String(name)
    })));
  });
  afterAll(async () => { await pool.end(); });

  it("summarizes the scene and splits a stream by category, without naming hidden channels", async () => {
    const { status, data } = await read<SceneInsights>("/api/insights");
    expect(status).toBe(200);
    expect(data.totals).toMatchObject({ hoursWatched: 1220, liveHours: 6, channelCount: 3 });
    expect(data.daily).toHaveLength(28);
    expect(data.daily.find((entry) => entry.day === day)).toMatchObject({ channelCount: 3, hoursWatched: 1220 });
    expect(data.topChannels.map(({ login, viewerCountAvg }) => [login, viewerCountAvg])).toEqual([["big", 100], ["small", 10]]);
    expect(data.topCategories.map(({ name, hoursWatched, channelCount }) => [name, hoursWatched, channelCount])).toEqual([["Chess", 1210, 3], ["Art", 10, 1]]);

    const art = await read<CategoryInsights>("/api/categories/2");
    expect(art.data).toMatchObject({ name: "Art", insights: { totals: { hoursWatched: 10, liveHours: 1 }, topChannels: [{ login: "small" }] } });
    expect((await app.request("/api/categories/999")).status).toBe(404);
    expect((await app.request("/api/categories/abc")).status).toBe(400);
  });

  it("lists regular chatters without bots, relayed messages or people who opted out, and applies a new opt-out at once", async () => {
    const messages = (chatter: string, count: number, source: string | null = null) => Array.from({ length: count }, (_, index) => ({
      twitchMessageId: `${chatter}-${source}-${index}`, broadcasterUserId: "big", twitchStreamId: "stream-big", chatterUserId: chatter,
      sharedChatSourceChannelId: source, receivedAt: at(18), rawText: "Must not be returned"
    }));
    await db.insert(chatMessages).values([...messages("fan", 6), ...messages("regular", 8), ...messages("regular", 9, "small"), ...messages("streamelements", 20),
      ...messages("secret", 12), ...messages("big", 30), ...messages("small", 4)]);
    await pool.query(`insert into membership_daily_summaries(context_id,subject_key,day,chatter_user_id,chatter_login,join_count,matched_milliseconds,estimated_milliseconds)
      select get_membership_context('big','stream-big'),'user:'||name,$1::date,name,name,1,ms,1800000 from (values('fan',7200000),('regular',3600000),('small',60000),('secret',9000000)) v(name,ms)`, [addDays(finnishDay(), -10)]);
    const { data } = await read<ChannelInsights>("/api/channels/big/insights");
    expect(data.chatters!.byMessages.map(({ login, value }) => [login, value])).toEqual([["regular", 8], ["fan", 6]]);
    expect(data.chatters!.byTime.map(({ login, value }) => [login, value])).toEqual([["fan", 9000], ["regular", 5400]]);
    expect(JSON.stringify(data)).not.toMatch(/secret|Must not/);
    expect(data.rank).toEqual({ position: 2, channelCount: 3 });
    expect(data.week.reduce((sum, hour) => sum + hour.hours, 0)).toBe(2);

    await db.insert(subjectPrivacyStates).values({ twitchUserId: "fan", publicProfileHidden: true });
    expect((await read<ChannelInsights>("/api/channels/big/insights")).data.chatters!.byMessages.map(({ login }) => login)).toEqual(["regular"]);
    expect((await app.request("/api/channels/hidden/insights")).status).toBe(404);
  });

  it("shows which channels share an audience", async () => {
    const claim = (await claimCommunityBuild(db))!;
    const node = (id: string, participants: number) => ({ id, chatters: 10, participants, community: "group", x: 0, y: 0 });
    await publishCommunityMap(db, claim, {
      nodes: [node("big", 40), node("hidden", 50), node("small", 20)],
      edges: [{ source: "big", target: "small", shared: 10, score: 0.4 }, { source: "big", target: "hidden", shared: 30, score: 0.6 }]
    }, { firstObservedAt: null, lastObservedAt: null, messages: 60, missingSession: 0, unknownSource: 0, relayedMessages: 0, qualifyingMemberships: 50,
      presence: { events: 40, unresolvedEvents: 0, recoveredEvents: 0, observedChannels: 2, snapshotChannels: 0, qualifyingMemberships: 20, presenceOnlyMemberships: 20 } });
    expect((await read<ChannelInsights>("/api/channels/big/insights")).data.audience).toEqual([expect.objectContaining({ login: "small", shared: 10, share: 0.25 })]);
    expect((await read<ChannelInsights>("/api/channels/small/insights")).data.audience).toEqual([expect.objectContaining({ login: "big", shared: 10, share: 0.5 })]);
  });
});
