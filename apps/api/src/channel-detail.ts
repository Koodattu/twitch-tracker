import { channelActivityHistory as streamActivityBuckets, streamSessions, streamSnapshotHistory as streamSnapshots, type DbClient } from "@twitch-tracker/db";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { addDays, earliestChannelPeriodEnd, finnishDay, finnishDayStart, finnishTimeZone, isChannelDay } from "@twitch-tracker/shared";
import { detailPage, detailPageNumberSchema, detailPageSize, viewerObservationFields } from "./detail-records.js";
import { summarizeChannelPeriod } from "./channel-period.js";

export const channelDetailQuerySchema = z.object({
  page: detailPageNumberSchema,
  day: z.string().refine((value) => isChannelDay(value)).optional()
});
export const channelOverviewQuerySchema = z.object({
  days: z.enum(["7", "30", "90"]).default("30").transform(Number),
  end: z.string().refine((value) => isChannelDay(value) && value >= earliestChannelPeriodEnd).optional()
});

const sessionFields = {
  twitchStreamId: streamSessions.twitchStreamId, latestTitle: streamSessions.latestTitle,
  latestCategoryName: streamSessions.latestCategoryName, latestCategoryId: streamSessions.latestCategoryId, startedAt: streamSessions.startedAt,
  endedAt: streamSessions.endedAt, lastSeenLiveAt: streamSessions.lastSeenLiveAt
};

async function withViewers<T extends { twitchStreamId: string }>(db: DbClient, sessions: T[]) {
  const ids = sessions.map((session) => session.twitchStreamId);
  const viewers = ids.length === 0 ? [] : (await db.execute<{ id: string; viewerCountAvg: number | null; viewerCountMax: number | null }>(sql`
    select s.twitch_stream_id as id, v.* from stream_sessions s cross join lateral (
      select round(sum(viewer_count_avg::numeric * bucket_minutes)
          / nullif(sum(bucket_minutes) filter (where viewer_count_avg is not null), 0))::int as "viewerCountAvg",
        max(viewer_count_max) as "viewerCountMax"
      from stream_activity_history a where a.twitch_stream_id = s.storage_key
    ) v where ${inArray(sql`s.twitch_stream_id`, ids)}
  `)).rows;
  const byId = new Map(viewers.map(({ id, ...counts }) => [id, counts]));
  return sessions.map((session) => ({ ...session, viewerCountAvg: null, viewerCountMax: null, ...byId.get(session.twitchStreamId) }));
}

async function readChannelPeriod(db: DbClient, broadcasterId: string, maxGapSeconds: number, from: Date, to: Date) {
  const sampleStart = new Date(from.getTime() - maxGapSeconds * 1000);
  const [messages, periodSessions, samples] = await Promise.all([
    // Chat can trail a session's last sighting, so look a day further back for its intervals.
    db.execute<{ day: string; messageCount: number }>(sql`
      select to_char(a.bucket_start at time zone ${finnishTimeZone}, 'YYYY-MM-DD') as day, sum(a.message_count)::int as "messageCount"
      from stream_sessions s cross join lateral (
        select bucket_start, message_count from stream_activity_history
        where twitch_stream_id = s.storage_key and bucket_start >= ${from} and bucket_start < ${to} offset 0
      ) a
      where s.broadcaster_user_id = ${broadcasterId} and s.started_at < ${to}
        and coalesce(s.ended_at, s.last_seen_live_at) >= ${new Date(from.getTime() - 86_400_000)}
      group by day having sum(a.message_count) > 0
    `),
    db.select(sessionFields).from(streamSessions).where(and(eq(streamSessions.broadcasterUserId, broadcasterId),
      lt(streamSessions.startedAt, to), gte(sql`coalesce(${streamSessions.endedAt}, ${streamSessions.lastSeenLiveAt})`, from))),
    db.select({ twitchStreamId: streamSnapshots.twitchStreamId, observedAt: streamSnapshots.observedAt,
      viewerCount: streamSnapshots.viewerCount, title: streamSnapshots.title,
      categoryId: streamSnapshots.categoryId, categoryName: streamSnapshots.categoryName })
      .from(streamSnapshots).where(and(eq(streamSnapshots.broadcasterUserId, broadcasterId),
        gte(streamSnapshots.observedAt, sampleStart), lt(streamSnapshots.observedAt, to)))
      .orderBy(asc(streamSnapshots.twitchStreamId), asc(streamSnapshots.observedAt), asc(streamSnapshots.id))
  ]);
  // Metadata is stored only on change. Seed each overlapping session once so a
  // category set before the chart window still applies to its sparse samples.
  const categorySeeds = periodSessions.length === 0 ? [] : await db.selectDistinctOn([streamSnapshots.twitchStreamId], {
    twitchStreamId: streamSnapshots.twitchStreamId,
    categoryId: streamSnapshots.categoryId, categoryName: streamSnapshots.categoryName
  }).from(streamSnapshots).where(and(
    inArray(streamSnapshots.twitchStreamId, periodSessions.map((session) => session.twitchStreamId)),
    lt(streamSnapshots.observedAt, sampleStart), isNotNull(streamSnapshots.title)
  )).orderBy(streamSnapshots.twitchStreamId, desc(streamSnapshots.observedAt), desc(streamSnapshots.id));
  const categories = new Map(categorySeeds.map((seed) => [seed.twitchStreamId, seed]));
  const resolvedSamples = samples.map((sample) => {
    // A title marks a full observation, including an explicit category removal.
    // Category-only legacy rows also remain usable without changing their meaning.
    if (sample.title != null || sample.categoryId != null || sample.categoryName != null) categories.set(sample.twitchStreamId, sample);
    const category = categories.get(sample.twitchStreamId);
    return { ...sample, categoryId: category?.categoryId ?? null, categoryName: category?.categoryName ?? null };
  });
  return summarizeChannelPeriod({ from, to, maxGapSeconds, sessions: periodSessions, samples: resolvedSamples, messages: messages.rows });
}

export async function getChannelOverview(db: DbClient, broadcasterId: string, maxGapSeconds = 360, period: { days: number; end?: string | undefined } = { days: 30 }) {
  const now = new Date();
  const toDay = period.end ?? finnishDay(now);
  const fromDay = addDays(toDay, 1 - period.days);
  const to = new Date(Math.min(now.getTime(), finnishDayStart(addDays(toDay, 1)).getTime()));
  const [recentSessions, liveSessions, summary] = await Promise.all([
    db.select(sessionFields).from(streamSessions).where(eq(streamSessions.broadcasterUserId, broadcasterId))
      .orderBy(desc(streamSessions.startedAt), desc(streamSessions.twitchStreamId)).limit(6).then((rows) => withViewers(db, rows)),
    db.select(sessionFields).from(streamSessions).where(and(eq(streamSessions.broadcasterUserId, broadcasterId), isNull(streamSessions.endedAt)))
      .orderBy(desc(streamSessions.startedAt), desc(streamSessions.twitchStreamId)).limit(1).then((rows) => withViewers(db, rows)),
    readChannelPeriod(db, broadcasterId, maxGapSeconds, finnishDayStart(fromDay), to)
  ]);
  return { fromDay, toDay, asOf: now.toISOString(), recentSessions, liveSession: liveSessions[0] ?? null, ...summary };
}

/** Days with a stream, newest first, with the same figures as the channel chart. */
async function getChannelDays(db: DbClient, broadcasterId: string, maxGapSeconds: number, page: number) {
  const { rows } = await db.execute<{ day: string }>(sql`
    select distinct to_char(d, 'YYYY-MM-DD') as day from stream_sessions s cross join lateral generate_series(
      date_trunc('day', s.started_at at time zone ${finnishTimeZone}),
      -- A stream ending exactly at midnight is not active on the next day.
      greatest(s.started_at, coalesce(s.ended_at, s.last_seen_live_at) - interval '1 microsecond') at time zone ${finnishTimeZone},
      interval '1 day') d
    where s.broadcaster_user_id = ${broadcasterId}
    order by day desc limit ${detailPageSize + 1} offset ${(page - 1) * detailPageSize}
  `);
  const { items, ...position } = detailPage(rows.map((row) => row.day), page);
  if (items.length === 0) return { items: [], ...position };
  const to = new Date(Math.min(Date.now(), finnishDayStart(addDays(items[0]!, 1)).getTime()));
  const { daily } = await readChannelPeriod(db, broadcasterId, maxGapSeconds, finnishDayStart(items.at(-1)!), to);
  return { items: daily.filter((record) => items.includes(record.day)).reverse(), ...position };
}

export async function getChannelDetail(db: DbClient, broadcasterId: string, kind: "sessions" | "daily" | "observations" | "buckets", maxGapSeconds: number, page: number, day?: string) {
  const limit = detailPageSize + 1;
  const offset = (page - 1) * detailPageSize;
  switch (kind) {
    case "sessions": {
      const sessions = detailPage(await db.select(sessionFields).from(streamSessions)
        .where(and(eq(streamSessions.broadcasterUserId, broadcasterId), day == null ? undefined : and(
          lt(streamSessions.startedAt, finnishDayStart(addDays(day, 1))),
          or(gte(streamSessions.startedAt, finnishDayStart(day)), gt(sql`coalesce(${streamSessions.endedAt}, ${streamSessions.lastSeenLiveAt})`, finnishDayStart(day)))
        )))
        .orderBy(desc(streamSessions.startedAt), desc(streamSessions.twitchStreamId)).limit(limit).offset(offset), page);
      return { ...sessions, items: await withViewers(db, sessions.items) };
    }
    case "daily": return getChannelDays(db, broadcasterId, maxGapSeconds, page);
    case "observations": return detailPage(await db.select({ ...viewerObservationFields, twitchStreamId: streamSnapshots.twitchStreamId })
      .from(streamSnapshots).where(eq(streamSnapshots.broadcasterUserId, broadcasterId))
      .orderBy(desc(streamSnapshots.observedAt), desc(streamSnapshots.id)).limit(limit).offset(offset), page);
    case "buckets": return detailPage(await db.select({
      twitchStreamId: streamActivityBuckets.twitchStreamId, bucketStart: streamActivityBuckets.bucketStart,
      bucketMinutes: streamActivityBuckets.bucketMinutes, viewerCountAvg: streamActivityBuckets.viewerCountAvg,
      viewerCountMax: streamActivityBuckets.viewerCountMax, messageCount: streamActivityBuckets.messageCount,
      activeChatterCount: streamActivityBuckets.activeChatterCount, joinCount: streamActivityBuckets.joinCount,
      partCount: streamActivityBuckets.partCount, eventCounts: streamActivityBuckets.eventCounts
    }).from(streamActivityBuckets)
      .where(eq(streamActivityBuckets.broadcasterUserId, broadcasterId))
      .orderBy(desc(streamActivityBuckets.bucketStart), desc(streamActivityBuckets.streamLabel), desc(streamActivityBuckets.bucketMinutes)).limit(limit).offset(offset), page);
  }
}
