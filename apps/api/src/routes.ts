import { randomBytes } from "node:crypto";
import { decryptSecret, encryptSecret, hashSessionToken, parseScopeList, type AppConfig } from "@twitch-tracker/config";
import {
  activeChatAssignmentStatuses,
  adminUsers,
  appUsers,
  chatAssignments,
  chatMembershipEvents,
  chatHistory as chatMessages,
  chatPresenceObservations,
  chatPresenceSnapshots,
  botAccounts,
  botAccountTokens,
  channelDailyStats,
  channelEvents,
  createChatAssignmentControl,
  eventProcessingFailures,
  eventsubSubscriptions,
  getPermanentAssignmentErrorScope,
  ingestionRuns,
  invalidateCommunityMaps,
  requestCommunityBuild,
  isPermanentAssignmentError,
  oauthAccounts,
  rateLimitObservations,
  privacyRequestEvents,
  privacyRequests,
  raids,
  rawEventsubEvents,
  rawIrcMessages,
  readRawIrcLines,
  sessions,
  subjectPrivacyStates,
  channelActivityHistory,
  streamActivityHistory as streamActivityBuckets,
  streamSessions,
  streamSnapshotHistory as streamSnapshots,
  streamSnapshots as liveSnapshots,
  twitchUsers,
  workerHeartbeats,
  type DbClient
} from "@twitch-tracker/db";
import { createEventSubEnvelope, eventSubHeaders, exchangeTwitchAuthorizationCode, FetchHelixAdapter, isEventSubMessageTimestampFresh, refreshTwitchUserAccessToken, TwitchAuthError, validateTwitchAccessToken, verifyEventSubSignature } from "@twitch-tracker/twitch";
import { and, desc, eq, getTableColumns, gt, ilike, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { createCategoryArt } from "./category-art.js";
import { createChannelSearch } from "./channel-search.js";
import { createInsights } from "./insights.js";
import { createVodThumbnailLookup } from "./vod-thumbnails.js";
import { getStreamDetail, getStreamOverview, streamDetailQuerySchema } from "./stream-detail.js";
import { channelDetailQuerySchema, channelOverviewQuerySchema, getChannelDetail, getChannelOverview } from "./channel-detail.js";
import { getCommunityMap, getCommunityBuildStatus } from "./community-map.js";
import { getCommunityChatterActivity } from "./community-chatter.js";
import { detailPage, detailPageNumberSchema, detailPageSize } from "./detail-records.js";

const { storageKey: userStorageKey, ...userFields } = getTableColumns(twitchUsers);
const { storageKey: streamStorageKey, ...streamFields } = getTableColumns(streamSessions);

type ApiBindings = {
  Variables: {
    config: AppConfig;
    db: DbClient;
  };
};

type CreateApiAppInput = {
  config: AppConfig;
  db: DbClient;
};

const loginParamSchema = z.object({ login: z.string().min(1).max(100) });
const streamParamSchema = z.object({ streamId: z.string().min(1).max(100) });
const categoryParamSchema = z.object({ categoryId: z.string().regex(/^\d{1,20}$/) });
const privacyRequestParamSchema = z.object({ requestId: z.string().uuid() });
const botChannelBlockParamSchema = z.object({
  botAccountId: z.string().uuid(),
  broadcasterUserId: z.string().min(1).max(100)
});
const privacyRequestBodySchema = z.object({
  requestType: z.enum(["public_profile_opt_out", "tracking_opt_out", "data_deletion"]),
  note: z.string().max(1000).optional()
});
const messageArchiveQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  q: z.string().trim().max(100).default("")
});
const recentStreamsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(50),
  status: z.enum(["all", "ended"]).default("all"),
  language: z.string().trim().min(1).max(10).optional(),
  finnish: z.enum(["true", "false"]).optional().transform((value) => value === "true")
});
const channelStreamsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(50)
});
const channelDirectoryQuerySchema = z.object({
  q: z.string().trim().max(100).default(""),
  page: detailPageNumberSchema
});
const channelSuggestionsQuerySchema = z.object({ q: z.string().trim().min(1).max(100) });
const channelViewerHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(500)
});
const channelActivityQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(90),
  buckets: z.coerce.number().int().min(1).max(200).default(200)
});
const sessionCookieName = "twitch_tracker_session";
const oauthStateCookieName = "twitch_oauth_state";
const botOauthStateCookieName = "twitch_bot_oauth_state";
const messageArchivePageSize = 100;

// The Nth newest live row bounds the Nth newest row in the union. Keep
// all ties and fall back to all history for deep or sparse result sets.
const livePageFloor = (rows: number) => sql`${chatMessages.receivedAt} >= coalesce((
  select received_at from chat_messages
  order by received_at desc offset ${rows - 1} limit 1
), '-infinity'::timestamptz)`;

// Aggregate by archive block before joining channels. Count distinct channel
// keys after the union so a channel in both tiers contributes only once.
async function chatterActivity(db: DbClient, chatterId: string, limit: 100 | 500) {
  const result = await db.execute<{
    archiveFloor: string | null; messageCount: number; channelCount: number; firstMessageAt: string | null; lastMessageAt: string | null;
  }>(sql`
    with archived as (
      select block_id,count(*) as messages,min(received_at) as first_at,max(received_at) as last_at
      from chat_archive_entries where chatter_user_id=encode_external_key(${chatterId})
      group by block_id
    ), totals as (
      select broadcaster_user_id,count(*) as messages,min(received_at) as first_at,max(received_at) as last_at
      from chat_message_records where chatter_user_id=encode_external_key(${chatterId})
      group by broadcaster_user_id
      union all
      select b.broadcaster_user_id,a.messages,a.first_at,a.last_at
      from archived a join chat_archive_blocks b on b.id=a.block_id
    )
    select coalesce(sum(messages),0)::int as "messageCount",
      count(distinct broadcaster_user_id)::int as "channelCount",
      min(first_at) as "firstMessageAt",max(last_at) as "lastMessageAt",
      -- Once these blocks cover a page, their earliest time is a candidate
      -- floor even if the blocks were packed in a different order.
      (select max(first_at)::text from (
        select first_at,sum(messages) over (order by first_at desc) as covered from archived
      ) ranked where covered >= ${limit}) as "archiveFloor"
    from totals
  `);
  const { archiveFloor, firstMessageAt, lastMessageAt, ...counts } = result.rows[0]!;
  const summary = {
    ...counts,
    firstMessageAt: firstMessageAt == null ? null : new Date(firstMessageAt).toISOString(),
    lastMessageAt: lastMessageAt == null ? null : new Date(lastMessageAt).toISOString()
  };
  let recentMessages = await recentChatterMessages(db, chatterId, limit, archiveFloor);
  // Erasure or retention between the two statements can invalidate the hint.
  // The combined page must fill above it or we retry without it.
  if (archiveFloor != null && recentMessages.length < limit) {
    recentMessages = await recentChatterMessages(db, chatterId, limit, null);
  }
  return { summary, recentMessages };
}

// The Nth live time is a safe inclusive lower bound even with ties or late arrivals.
// Drive the archive probe from that bound, then look up only the winning rows.
const recentChatterMessages = async (db: DbClient, chatterId: string, limit: 100 | 500, archiveFloor: string | null) => {
  const result = await db.execute<{
    messageId: Buffer; broadcasterUserId: string; broadcasterLogin: string | null;
    broadcasterDisplayName: string | null; twitchStreamId: Buffer | null;
    sentAt: string | null; receivedAt: string; rawText: string | null; source: string; messageType?: string;
  }>(sql`
    with recent as materialized (
      select twitch_message_id,received_at,sent_at,raw_text,source,message_type,broadcaster_user_id,twitch_stream_id,null::int as block_id
      from chat_message_records where chatter_user_id=encode_external_key(${chatterId})
        ${archiveFloor == null ? sql`` : sql`and received_at >= ${archiveFloor}::timestamptz`}
      order by received_at desc,twitch_message_id desc limit ${limit}
    ), past as (
      select e.*
      from (select case when count(*)=${limit} then min(received_at) else coalesce(${archiveFloor}::timestamptz,'-infinity') end as since
        from recent) bounds
      cross join lateral (
        select twitch_message_id,received_at,sent_at,raw_text,block_id
        from chat_archive_entries
        where chatter_user_id=encode_external_key(${chatterId}) and received_at>=bounds.since
        order by received_at desc,twitch_message_id desc limit ${limit}
      ) e
    ), page as (
      select * from recent
      union all
      select e.twitch_message_id,e.received_at,e.sent_at,e.raw_text,'','',null,null,e.block_id
      from past e
      order by received_at desc,twitch_message_id desc limit ${limit}
    )
    select m.twitch_message_id as "messageId",
      u.twitch_user_id as "broadcasterUserId",
      u.login as "broadcasterLogin",u.display_name as "broadcasterDisplayName",
      coalesce(m.twitch_stream_id,b.twitch_stream_id) as "twitchStreamId",
      m.sent_at as "sentAt",m.received_at as "receivedAt",m.raw_text as "rawText",
      m.source
      ${limit === 500 ? sql`,m.message_type as "messageType"` : sql``}
    from page m left join lateral (
      select broadcaster_user_id,twitch_stream_id from chat_archive_blocks where id=m.block_id limit 1
    ) b on true
    join twitch_users u on u.storage_key=coalesce(m.broadcaster_user_id,b.broadcaster_user_id)
    order by m.received_at desc,m.twitch_message_id desc
  `);
  return result.rows.map(message => ({
    ...message,
    messageId: chatMessages.twitchMessageId.mapFromDriverValue(message.messageId),
    twitchStreamId: message.twitchStreamId == null ? null : chatMessages.twitchStreamId.mapFromDriverValue(message.twitchStreamId),
    source: chatMessages.source.mapFromDriverValue(message.source),
    ...(message.messageType == null ? {} : { messageType: chatMessages.messageType.mapFromDriverValue(message.messageType) }),
    sentAt: message.sentAt == null ? null : new Date(message.sentAt).toISOString(),
    receivedAt: new Date(message.receivedAt).toISOString()
  }));
};

const twitchTokenValidationIntervalMs = 55 * 60 * 1000;
const sessionLastSeenUpdateIntervalMs = 5 * 60 * 1000;
const publicSubjectVisibilityCondition = or(
  isNull(subjectPrivacyStates.twitchUserId),
  and(eq(subjectPrivacyStates.publicProfileHidden, false), eq(subjectPrivacyStates.trackingOptedOut, false))
);

export const createApiApp = ({ config, db }: CreateApiAppInput) => {
  const app = new Hono<ApiBindings>();
  const getVodThumbnail = createVodThumbnailLookup(config);
  const channelSearch = createChannelSearch(db);
  const insights = createInsights(db);
  const getCategoryArt = createCategoryArt();

  app.onError((error, c) => {
    if (error instanceof z.ZodError) {
      return c.json({ error: { code: "invalid_request", message: "Check the request parameters." } }, 400);
    }
    if (error instanceof HTTPException) {
      const response = error.getResponse();
      return c.newResponse(response.body, response);
    }
    // Error messages and database errors can contain input values or credentials.
    console.error(JSON.stringify({ level: "error", message: "API request failed", method: c.req.method, route: routePath(c), errorType: error.name }));
    return c.text("Internal Server Error", 500);
  });

  app.use("*", async (c, next) => {
    c.set("config", config);
    c.set("db", db);
    await next();
  });

  app.get("/api/health/live", (c) => {
    return c.json({
      data: {
        ok: true,
        mode: c.get("config").APP_MODE,
        timestamp: new Date().toISOString()
      }
    });
  });

  app.get("/api/health", async (c) => {
    try {
      await c.get("db").execute(sql`select 1`);
      return c.json({
        data: {
          ok: true,
          mode: c.get("config").APP_MODE,
          timestamp: new Date().toISOString()
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ level: "error", message: "api readiness check failed", error: message }));
      return c.json({
        data: {
          ok: false,
          timestamp: new Date().toISOString()
        }
      }, 503);
    }
  });

  app.get("/api/communities", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ data: await getCommunityMap(c.get("db")) });
  });

  app.get("/api/internal/communities", requireAdmin, async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ data: await getCommunityBuildStatus(c.get("db")) });
  });

  app.post("/api/internal/communities/build", requireAdmin, async (c) => {
    if (c.req.header("origin") !== new URL(c.get("config").PUBLIC_WEB_URL).origin) {
      return c.json({ error: { code: "forbidden", message: "Build the map from the administrator page." } }, 403);
    }
    await requestCommunityBuild(c.get("db"));
    c.header("Cache-Control", "no-store");
    return c.json({ data: await getCommunityBuildStatus(c.get("db")) }, 202);
  });

  app.get("/api/insights", async (c) => {
    c.header("Cache-Control", "no-store");
    const data = await insights.getSceneInsights();
    return data == null
      ? c.json({ error: { code: "not_ready", message: "Statistics are being prepared." } }, 503)
      : c.json({ data });
  });

  app.get("/api/categories/:categoryId", async (c) => {
    const { categoryId } = categoryParamSchema.parse(c.req.param());
    c.header("Cache-Control", "no-store");
    const data = await insights.getCategoryInsights(categoryId);
    return data == null ? c.json({ error: { code: "not_found", message: "Category not found." } }, 404) : c.json({ data });
  });

  app.get("/api/categories/:categoryId/art", async (c) => {
    const { categoryId } = categoryParamSchema.parse(c.req.param());
    const url = await getCategoryArt(categoryId, c.req.query("size") === "large" ? "large" : "small");
    c.header("Cache-Control", `public, max-age=${url == null ? 600 : 86_400}`);
    return url == null ? c.body(null, 204) : c.redirect(url);
  });

  app.get("/api/streams/live", async (c) => {
    const db = c.get("db");
    const canSeeSuppressed = await hasAdminAccess(c);
    // Keep outer references qualified: Drizzle unqualifies interpolated columns in single-table selections.
    const latestSnapshot = db
      .select({
        viewerCount: liveSnapshots.viewerCount,
        observedAt: liveSnapshots.observedAt,
        thumbnailUrl: sql<string | null>`coalesce(
          ${liveSnapshots.thumbnailUrl},
          (
            select metadata.thumbnail_url
            from stream_snapshots metadata
            where metadata.twitch_stream_id = stream_snapshots.twitch_stream_id
              and metadata.title is not null
              and metadata.observed_at <= stream_snapshots.observed_at
            order by metadata.observed_at desc, metadata.id desc
            limit 1
          )
        )`.as("thumbnail_url")
      })
      .from(liveSnapshots)
      .where(eq(liveSnapshots.twitchStreamId, streamStorageKey))
      .orderBy(desc(liveSnapshots.observedAt), desc(liveSnapshots.id))
      .limit(1)
      .as("latest_snapshot");

    const rows = await db
      .select({
        streamId: streamSessions.twitchStreamId,
        broadcasterId: streamSessions.broadcasterUserId,
        broadcasterLogin: twitchUsers.login,
        broadcasterDisplayName: twitchUsers.displayName,
        broadcasterProfileImageUrl: twitchUsers.profileImageUrl,
        title: streamSessions.latestTitle,
        categoryId: streamSessions.latestCategoryId,
        categoryName: streamSessions.latestCategoryName,
        language: streamSessions.language,
        finnishMatchReason: streamSessions.finnishMatchReason,
        viewerCount: latestSnapshot.viewerCount,
        viewerObservedAt: latestSnapshot.observedAt,
        thumbnailUrl: latestSnapshot.thumbnailUrl,
        startedAt: streamSessions.startedAt,
        firstSeenAt: streamSessions.firstSeenAt,
        lastSeenLiveAt: streamSessions.lastSeenLiveAt
      })
      .from(streamSessions)
      .leftJoin(twitchUsers, eq(streamSessions.broadcasterUserId, twitchUsers.twitchUserId))
      .leftJoinLateral(latestSnapshot, sql`true`)
      .leftJoin(subjectPrivacyStates, eq(streamSessions.broadcasterUserId, subjectPrivacyStates.twitchUserId))
      .where(canSeeSuppressed
        ? and(isNull(streamSessions.endedAt), eq(streamSessions.isFinnishEligible, true))
        : and(
            isNull(streamSessions.endedAt),
            eq(streamSessions.isFinnishEligible, true),
            publicSubjectVisibilityCondition
          ))
      .orderBy(desc(sql<number>`coalesce(${latestSnapshot.viewerCount}, -1)`), desc(streamSessions.lastSeenLiveAt), streamSessions.twitchStreamId);

    const liveRows = rows;
    const streamIds = liveRows.map((row) => row.streamId);
    const assignmentStatusByStream = await createChatAssignmentControl(db).getEffectiveStatuses(streamIds);

    return c.json({
      data: liveRows.map((row) => {
        const chatAssignmentStatus = assignmentStatusByStream.get(row.streamId) ?? null;
        return {
          ...row,
          viewerObservedAt: row.viewerObservedAt?.toISOString() ?? null,
          chatAssignmentStatus,
          isChatTracked: chatAssignmentStatus === "joined",
          startedAt: row.startedAt.toISOString(),
          firstSeenAt: row.firstSeenAt.toISOString(),
          lastSeenLiveAt: row.lastSeenLiveAt.toISOString()
        };
      })
    });
  });

  app.get("/api/streams/recent", async (c) => {
    const query = recentStreamsQuerySchema.parse({
      limit: c.req.query("limit"),
      status: c.req.query("status"),
      language: c.req.query("language"),
      finnish: c.req.query("finnish")
    });
    const db = c.get("db");
    const canSeeSuppressed = await hasAdminAccess(c);
    const rows = await db
      .select({
        streamId: streamSessions.twitchStreamId,
        broadcasterId: streamSessions.broadcasterUserId,
        broadcasterLogin: twitchUsers.login,
        broadcasterDisplayName: twitchUsers.displayName,
        broadcasterProfileImageUrl: twitchUsers.profileImageUrl,
        title: streamSessions.latestTitle,
        categoryId: streamSessions.latestCategoryId,
        categoryName: streamSessions.latestCategoryName,
        finnishMatchReason: streamSessions.finnishMatchReason,
        startedAt: streamSessions.startedAt,
        endedAt: streamSessions.endedAt
      })
      .from(streamSessions)
      .leftJoin(twitchUsers, eq(streamSessions.broadcasterUserId, twitchUsers.twitchUserId))
      .leftJoin(subjectPrivacyStates, eq(streamSessions.broadcasterUserId, subjectPrivacyStates.twitchUserId))
      .where(and(
        query.status === "ended" ? isNotNull(streamSessions.endedAt) : undefined,
        query.finnish ? isNotNull(streamSessions.finnishMatchReason) : undefined,
        query.language == null ? undefined : eq(streamSessions.language, query.language),
        canSeeSuppressed ? undefined : publicSubjectVisibilityCondition
      ))
      .orderBy(query.status === "ended" ? desc(streamSessions.endedAt) : desc(streamSessions.startedAt), desc(streamSessions.twitchStreamId))
      .limit(query.limit);

    return c.json({
      data: rows.map((row) => ({
        ...row,
        startedAt: row.startedAt.toISOString(),
        endedAt: toIso(row.endedAt),
        thumbnailUrl: row.endedAt == null ? null : `/api/streams/${encodeURIComponent(row.streamId)}/thumbnail`
      }))
    });
  });

  app.get("/api/streams/:streamId/thumbnail", async (c) => {
    const { streamId } = streamParamSchema.parse(c.req.param());
    const [row] = await c.get("db")
      .select({
        broadcasterId: streamSessions.broadcasterUserId,
        endedAt: streamSessions.endedAt,
        publicProfileHidden: subjectPrivacyStates.publicProfileHidden,
        trackingOptedOut: subjectPrivacyStates.trackingOptedOut
      })
      .from(streamSessions)
      .leftJoin(subjectPrivacyStates, eq(streamSessions.broadcasterUserId, subjectPrivacyStates.twitchUserId))
      .where(eq(streamSessions.twitchStreamId, streamId))
      .limit(1);

    c.header("Cache-Control", "private, no-store");
    if (row == null || (isSubjectSuppressed(row) && !(await hasAdminAccess(c)))) {
      return c.body(null, 404);
    }
    if (row.endedAt == null) return c.body(null, 204);

    const thumbnail = await getVodThumbnail(row.broadcasterId, streamId);
    return thumbnail == null ? c.body(null, 204) : c.redirect(thumbnail);
  });

  const requireStreamAccess: MiddlewareHandler<ApiBindings> = async (c, next) => {
    const { streamId } = streamParamSchema.parse(c.req.param());
    const [row] = await c.get("db").select({
      publicProfileHidden: subjectPrivacyStates.publicProfileHidden,
      trackingOptedOut: subjectPrivacyStates.trackingOptedOut
    }).from(streamSessions)
      .leftJoin(subjectPrivacyStates, eq(streamSessions.broadcasterUserId, subjectPrivacyStates.twitchUserId))
      .where(eq(streamSessions.twitchStreamId, streamId)).limit(1);
    if (row == null || (isSubjectSuppressed(row) && !(await hasPrivilegedAccess(c)))) {
      return c.json({ error: { code: "not_found", message: "Stream not found." } }, 404);
    }
    c.header("Cache-Control", "private, no-store");
    await next();
  };

  app.get("/api/streams/:streamId/overview", requireStreamAccess, async (c) => {
    return c.json({ data: await getStreamOverview(c.get("db"), c.req.param("streamId")) });
  });

  for (const kind of ["observations", "buckets", "events", "messages", "membership", "presence"] as const) {
    const isPrivate = kind === "messages" || kind === "membership" || kind === "presence";
    const path = `${isPrivate ? "/api/private/streams" : "/api/streams"}/:streamId/${kind}`;
    const handler: MiddlewareHandler<ApiBindings> = async (c) => {
      const query = streamDetailQuerySchema.safeParse(c.req.query());
      if (!query.success || (kind === "events" && ["from", "to"].some((key) => (c.req.queries(key)?.length ?? 0) > 1))) {
        return c.json({ error: { code: "invalid_query", message: "Check the page number and time filters." } }, 400);
      }
      return c.json({ data: await getStreamDetail(c.get("db"), c.req.param("streamId")!, kind, query.data) });
    };
    if (isPrivate) app.get(path, requireInternal, requireStreamAccess, handler);
    else app.get(path, requireStreamAccess, handler);
  }

  app.get("/api/streams/:streamId/activity", async (c) => {
    const params = streamParamSchema.parse(c.req.param());
    const db = c.get("db");
    const [row] = await db
      .select({
        stream: streamFields,
        publicProfileHidden: subjectPrivacyStates.publicProfileHidden,
        trackingOptedOut: subjectPrivacyStates.trackingOptedOut
      })
      .from(streamSessions)
      .leftJoin(subjectPrivacyStates, eq(streamSessions.broadcasterUserId, subjectPrivacyStates.twitchUserId))
      .where(eq(streamSessions.twitchStreamId, params.streamId))
      .limit(1);

    if (row == null) {
      return c.json({ error: { code: "not_found", message: "Stream not found." } }, 404);
    }

    if (isSubjectSuppressed(row) && !(await hasPrivilegedAccess(c))) {
      return c.json({ error: { code: "not_found", message: "Stream not found." } }, 404);
    }

    const [totalRows, snapshots, buckets, events, streamRaids] = await Promise.all([
      db
        .select({
          viewerCountMax: sql<number | null>`max(${streamActivityBuckets.viewerCountMax})`,
          viewerCountAvg: sql<number | null>`round(sum(${streamActivityBuckets.viewerCountAvg}::numeric * ${streamActivityBuckets.bucketMinutes})
            / nullif(sum(${streamActivityBuckets.bucketMinutes}) filter (where ${streamActivityBuckets.viewerCountAvg} is not null), 0))::int`,
          messageCount: sql<number>`coalesce(sum(${streamActivityBuckets.messageCount}), 0)::int`,
          joinCount: sql<number>`coalesce(sum(${streamActivityBuckets.joinCount}), 0)::int`,
          partCount: sql<number>`coalesce(sum(${streamActivityBuckets.partCount}), 0)::int`,
          activeChatterCountMax: sql<number | null>`max(${streamActivityBuckets.activeChatterCount})`
        })
        .from(streamActivityBuckets)
        .where(eq(streamActivityBuckets.twitchStreamId, params.streamId)),
      db
        .select({
          observedAt: streamSnapshots.observedAt,
          viewerCount: streamSnapshots.viewerCount,
          title: sql<string | null>`coalesce(
            ${streamSnapshots.title},
            (
              select metadata.title
              from stream_snapshots metadata
              where metadata.twitch_stream_id = stream_snapshot_history.twitch_stream_id
                and metadata.title is not null
                and metadata.observed_at <= stream_snapshot_history.observed_at
              order by metadata.observed_at desc, metadata.id desc
              limit 1
            )
          )`,
          categoryName: sql<string | null>`coalesce(
            ${streamSnapshots.categoryName},
            (
              select metadata.category_name
              from stream_snapshots metadata
              where metadata.twitch_stream_id = stream_snapshot_history.twitch_stream_id
                and metadata.title is not null
                and metadata.observed_at <= stream_snapshot_history.observed_at
              order by metadata.observed_at desc, metadata.id desc
              limit 1
            )
          )`
        })
        .from(streamSnapshots)
        .where(eq(streamSnapshots.twitchStreamId, params.streamId))
        .orderBy(desc(streamSnapshots.observedAt), desc(streamSnapshots.id))
        .limit(500),
      db
        .select({
          bucketStart: streamActivityBuckets.bucketStart,
          bucketMinutes: streamActivityBuckets.bucketMinutes,
          viewerCountMin: streamActivityBuckets.viewerCountMin,
          viewerCountMax: streamActivityBuckets.viewerCountMax,
          viewerCountAvg: streamActivityBuckets.viewerCountAvg,
          messageCount: streamActivityBuckets.messageCount,
          joinCount: streamActivityBuckets.joinCount,
          partCount: streamActivityBuckets.partCount,
          activeChatterCount: streamActivityBuckets.activeChatterCount,
          eventCounts: streamActivityBuckets.eventCounts
        })
        .from(streamActivityBuckets)
        .where(eq(streamActivityBuckets.twitchStreamId, params.streamId))
        .orderBy(desc(streamActivityBuckets.bucketStart), desc(streamActivityBuckets.bucketMinutes))
        .limit(300),
      db
        .select({
          id: channelEvents.id,
          eventType: channelEvents.eventType,
          actorUserId: channelEvents.actorUserId,
          occurredAt: channelEvents.occurredAt,
          source: channelEvents.source,
          sourceEventId: channelEvents.sourceEventId
        })
        .from(channelEvents)
        .where(eq(channelEvents.twitchStreamId, params.streamId))
        .orderBy(desc(channelEvents.occurredAt))
        .limit(100),
      db
        .select({
          id: raids.id,
          sourceBroadcasterUserId: raids.sourceBroadcasterUserId,
          targetBroadcasterUserId: raids.targetBroadcasterUserId,
          viewerCount: raids.viewerCount,
          occurredAt: raids.occurredAt
        })
        .from(raids)
        .where(or(eq(raids.sourceStreamId, params.streamId), eq(raids.targetStreamId, params.streamId)))
        .orderBy(desc(raids.occurredAt))
        .limit(100)
    ]);
    const totals = totalRows[0];

    return c.json({
      data: {
        totals: {
          viewerCountMax: totals?.viewerCountMax ?? null,
          viewerCountAvg: totals?.viewerCountAvg ?? null,
          messageCount: totals?.messageCount ?? 0,
          joinCount: totals?.joinCount ?? 0,
          partCount: totals?.partCount ?? 0,
          activeChatterCountMax: totals?.activeChatterCountMax ?? null
        },
        snapshots: snapshots.map((snapshot) => ({
          ...snapshot,
          observedAt: snapshot.observedAt.toISOString()
        })),
        buckets: buckets.map((bucket) => ({
          ...bucket,
          bucketStart: bucket.bucketStart.toISOString()
        })),
        events: events.map((event) => ({
          ...event,
          occurredAt: event.occurredAt.toISOString()
        })),
        raids: streamRaids.map((raid) => ({
          ...raid,
          occurredAt: raid.occurredAt.toISOString()
        }))
      }
    });
  });

  app.get("/api/streams/:streamId", async (c) => {
    const params = streamParamSchema.parse(c.req.param());
    const [row] = await c
      .get("db")
      .select({
        stream: streamFields,
        broadcasterLogin: twitchUsers.login,
        broadcasterDisplayName: twitchUsers.displayName,
        broadcasterProfileImageUrl: twitchUsers.profileImageUrl,
        publicProfileHidden: subjectPrivacyStates.publicProfileHidden,
        trackingOptedOut: subjectPrivacyStates.trackingOptedOut
      })
      .from(streamSessions)
      .leftJoin(twitchUsers, eq(streamSessions.broadcasterUserId, twitchUsers.twitchUserId))
      .leftJoin(subjectPrivacyStates, eq(streamSessions.broadcasterUserId, subjectPrivacyStates.twitchUserId))
      .where(eq(streamSessions.twitchStreamId, params.streamId))
      .limit(1);

    if (row == null) {
      return c.json({ error: { code: "not_found", message: "Stream not found." } }, 404);
    }

    if (isSubjectSuppressed(row) && !(await hasPrivilegedAccess(c))) {
      return c.json({ error: { code: "not_found", message: "Stream not found." } }, 404);
    }

    return c.json({
      data: {
        ...row.stream,
        broadcasterLogin: row.broadcasterLogin,
        broadcasterDisplayName: row.broadcasterDisplayName,
        broadcasterProfileImageUrl: row.broadcasterProfileImageUrl,
        canInspectRaw: await hasPrivilegedAccess(c)
      }
    });
  });

  app.get("/api/channel-suggestions", async (c) => {
    const { q } = channelSuggestionsQuerySchema.parse(c.req.query());
    c.header("Cache-Control", "private, max-age=30");
    return c.json({ data: await channelSearch.suggest(q) });
  });

  app.get("/api/channels", async (c) => {
    const query = channelDirectoryQuerySchema.parse(c.req.query());
    const canSeeSuppressed = await hasAdminAccess(c);
    c.header("Cache-Control", "private, no-store");
    if (query.q !== "") {
      const rows = await channelSearch.search({ query: query.q, pattern: `%${escapeLikePattern(query.q)}%`, includeHidden: canSeeSuppressed,
        limit: detailPageSize + 1, offset: (query.page - 1) * detailPageSize });
      return c.json({ data: { ...detailPage(rows, query.page), pageSize: detailPageSize } });
    }
    const db = c.get("db");
    // A channel's history remains discoverable after its Finnish stream ends.
    const fields = {
      broadcasterUserId: streamSessions.broadcasterUserId,
      latestStreamId: streamSessions.twitchStreamId,
      latestTitle: streamSessions.latestTitle,
      latestCategoryId: streamSessions.latestCategoryId,
      latestCategoryName: streamSessions.latestCategoryName,
      startedAt: streamSessions.startedAt,
      endedAt: streamSessions.endedAt,
      lastSeenLiveAt: streamSessions.lastSeenLiveAt
    };
    const eligible = or(eq(streamSessions.isFinnishEligible, true), isNotNull(streamSessions.finnishMatchReason));
    const visible = and(isNotNull(twitchUsers.login), sql`${twitchUsers.login} <> ''`,
      canSeeSuppressed ? undefined : publicSubjectVisibilityCondition);
    // Look ahead at most ten pages in start-time index order. If these sessions
    // cover enough visible channels (including pagination's extra row), no earlier
    // session can change this page. Include all ties and fall back on sparse history.
    const needed = query.page * detailPageSize + 1;
    const probeLimit = detailPageSize * 10;
    const sample = db.select({
      broadcaster: streamSessions.broadcasterUserId, started: streamSessions.startedAt
    }).from(streamSessions)
      .innerJoin(twitchUsers, eq(streamSessions.broadcasterUserId, twitchUsers.twitchUserId))
      .leftJoin(subjectPrivacyStates, eq(twitchUsers.twitchUserId, subjectPrivacyStates.twitchUserId))
      .where(and(eligible, visible))
      .orderBy(desc(streamSessions.startedAt)).limit(Math.min(needed * 2, probeLimit)).as("sample");
    const floor = needed > probeLimit ? undefined : sql`stream_sessions.started_at >= coalesce((
      select min(started_at) from ${sample} having count(distinct broadcaster_user_id) >= ${needed}
    ), '-infinity'::timestamptz)`;
    const latest = db.selectDistinctOn([streamSessions.broadcasterUserId], fields).from(streamSessions)
      .where(and(eligible, floor))
      .orderBy(streamSessions.broadcasterUserId, desc(streamSessions.startedAt), desc(streamSessions.twitchStreamId))
      .as("latest_finnish_stream");
    const rows = await db.select({
      twitchUserId: twitchUsers.twitchUserId, login: twitchUsers.login,
      displayName: twitchUsers.displayName, profileImageUrl: twitchUsers.profileImageUrl,
      latestStreamId: latest.latestStreamId, latestTitle: latest.latestTitle,
      latestCategoryId: latest.latestCategoryId, latestCategoryName: latest.latestCategoryName, startedAt: latest.startedAt, endedAt: latest.endedAt,
      lastSeenLiveAt: latest.lastSeenLiveAt
    }).from(latest)
      .innerJoin(twitchUsers, eq(latest.broadcasterUserId, twitchUsers.twitchUserId))
      .leftJoin(subjectPrivacyStates, eq(twitchUsers.twitchUserId, subjectPrivacyStates.twitchUserId))
      .where(visible)
      .orderBy(desc(latest.startedAt), twitchUsers.login, twitchUsers.twitchUserId)
      .limit(detailPageSize + 1).offset((query.page - 1) * detailPageSize);
    return c.json({ data: { ...detailPage(rows, query.page), pageSize: detailPageSize } });
  });

  app.get("/api/internal/communities/chatters/:login", requireAdmin, async (c) => {
    c.header("Cache-Control", "no-store");
    const login = z.string().regex(/^[a-z0-9_]{1,25}$/i).parse(c.req.param("login")).toLowerCase();
    const expectedMap = z.string().datetime().optional().parse(c.req.query("map"));
    return c.json({ data: await getCommunityChatterActivity(c.get("db"), login, expectedMap) });
  });

  app.get("/api/channels/:login", async (c) => {
    const params = loginParamSchema.parse(c.req.param());
    const [row] = await c
      .get("db")
      .select({
        user: userFields,
        publicProfileHidden: subjectPrivacyStates.publicProfileHidden,
        trackingOptedOut: subjectPrivacyStates.trackingOptedOut
      })
      .from(twitchUsers)
      .leftJoin(subjectPrivacyStates, eq(twitchUsers.twitchUserId, subjectPrivacyStates.twitchUserId))
      .where(eq(twitchUsers.login, params.login.toLowerCase()))
      .limit(1);

    if (row == null) {
      return c.json({ error: { code: "not_found", message: "Channel not found." } }, 404);
    }

    if (isSubjectSuppressed(row) && !(await hasPrivilegedAccess(c))) {
      return c.json({ error: { code: "not_found", message: "Channel not found." } }, 404);
    }

    return c.json({ data: row.user });
  });

  for (const kind of ["overview", "insights", "sessions", "daily", "observations", "buckets"] as const) {
    app.get(`/api/channels/:login/${kind}`, async (c) => {
      const params = loginParamSchema.parse(c.req.param());
      const query = channelDetailQuerySchema.safeParse(c.req.query());
      if ([...(kind === "overview" ? ["days", "end"] : []), "day"].some((key) => (c.req.queries(key)?.length ?? 0) > 1)) {
        return c.json({ error: { code: "invalid_query", message: "Use one value for each period or date option." } }, 400);
      }
      if (!query.success) return c.json({ error: { code: "invalid_query", message: "Check the page number and date." } }, 400);
      const period = channelOverviewQuerySchema.safeParse(kind === "overview" ? c.req.query() : {});
      if (!period.success) return c.json({ error: { code: "invalid_query", message: "Choose 7, 30 or 90 days and a valid past or current end date." } }, 400);
      const [channel] = await c.get("db").select({
        twitchUserId: twitchUsers.twitchUserId,
        publicProfileHidden: subjectPrivacyStates.publicProfileHidden,
        trackingOptedOut: subjectPrivacyStates.trackingOptedOut
      }).from(twitchUsers)
        .leftJoin(subjectPrivacyStates, eq(twitchUsers.twitchUserId, subjectPrivacyStates.twitchUserId))
        .where(eq(twitchUsers.login, params.login.toLowerCase())).limit(1);
      if (channel == null || (isSubjectSuppressed(channel) && !(await hasPrivilegedAccess(c)))) {
        return c.json({ error: { code: "not_found", message: "Channel not found." } }, 404);
      }
      c.header("Cache-Control", "private, no-store");
      const maxGapSeconds = Math.max(config.DISCOVERY_INTERVAL_MS, config.KNOWN_CHANNEL_DISCOVERY_INTERVAL_MS) * 2 / 1000;
      const data = kind === "overview"
        ? await getChannelOverview(c.get("db"), channel.twitchUserId, maxGapSeconds, period.data)
        : kind === "insights" ? await insights.getChannelInsights(channel.twitchUserId)
        : await getChannelDetail(c.get("db"), channel.twitchUserId, kind, maxGapSeconds, query.data.page, query.data.day);
      return c.json({ data });
    });
  }

  app.get("/api/channels/:login/streams", async (c) => {
    const params = loginParamSchema.parse(c.req.param());
    const query = channelStreamsQuerySchema.parse({ limit: c.req.query("limit") });
    const [channel] = await c
      .get("db")
      .select({
        twitchUserId: twitchUsers.twitchUserId,
        publicProfileHidden: subjectPrivacyStates.publicProfileHidden,
        trackingOptedOut: subjectPrivacyStates.trackingOptedOut
      })
      .from(twitchUsers)
      .leftJoin(subjectPrivacyStates, eq(twitchUsers.twitchUserId, subjectPrivacyStates.twitchUserId))
      .where(eq(twitchUsers.login, params.login.toLowerCase()))
      .limit(1);

    if (channel == null) {
      return c.json({ error: { code: "not_found", message: "Channel not found." } }, 404);
    }

    if (isSubjectSuppressed(channel) && !(await hasPrivilegedAccess(c))) {
      return c.json({ error: { code: "not_found", message: "Channel not found." } }, 404);
    }

    const rows = await c
      .get("db")
      .select({
        stream: streamFields
      })
      .from(streamSessions)
      .leftJoin(twitchUsers, eq(streamSessions.broadcasterUserId, twitchUsers.twitchUserId))
      .where(eq(streamSessions.broadcasterUserId, channel.twitchUserId))
      .orderBy(desc(streamSessions.startedAt))
      .limit(query.limit);

    return c.json({ data: rows.map((row) => row.stream) });
  });

  app.get("/api/channels/:login/viewer-history", async (c) => {
    const params = loginParamSchema.parse(c.req.param());
    const query = channelViewerHistoryQuerySchema.parse({ limit: c.req.query("limit") });
    const [channel] = await c
      .get("db")
      .select({
        twitchUserId: twitchUsers.twitchUserId,
        publicProfileHidden: subjectPrivacyStates.publicProfileHidden,
        trackingOptedOut: subjectPrivacyStates.trackingOptedOut
      })
      .from(twitchUsers)
      .leftJoin(subjectPrivacyStates, eq(twitchUsers.twitchUserId, subjectPrivacyStates.twitchUserId))
      .where(eq(twitchUsers.login, params.login.toLowerCase()))
      .limit(1);

    if (channel == null) {
      return c.json({ error: { code: "not_found", message: "Channel not found." } }, 404);
    }

    if (isSubjectSuppressed(channel) && !(await hasPrivilegedAccess(c))) {
      return c.json({ error: { code: "not_found", message: "Channel not found." } }, 404);
    }

    const rows = await c
      .get("db")
      .select({
        twitchStreamId: streamSnapshots.twitchStreamId,
        observedAt: streamSnapshots.observedAt,
        viewerCount: streamSnapshots.viewerCount,
        title: sql<string | null>`coalesce(
          ${streamSnapshots.title},
          (
            select metadata.title
            from stream_snapshots metadata
            where metadata.twitch_stream_id = stream_snapshot_history.twitch_stream_id
              and metadata.title is not null
              and metadata.observed_at <= stream_snapshot_history.observed_at
            order by metadata.observed_at desc, metadata.id desc
            limit 1
          )
        )`,
        categoryId: sql<string | null>`coalesce(
          ${streamSnapshots.categoryId},
          (
            select metadata.category_id
            from stream_snapshots metadata
            where metadata.twitch_stream_id = stream_snapshot_history.twitch_stream_id
              and metadata.title is not null
              and metadata.observed_at <= stream_snapshot_history.observed_at
            order by metadata.observed_at desc, metadata.id desc
            limit 1
          )
        )`,
        categoryName: sql<string | null>`coalesce(
          ${streamSnapshots.categoryName},
          (
            select metadata.category_name
            from stream_snapshots metadata
            where metadata.twitch_stream_id = stream_snapshot_history.twitch_stream_id
              and metadata.title is not null
              and metadata.observed_at <= stream_snapshot_history.observed_at
            order by metadata.observed_at desc, metadata.id desc
            limit 1
          )
        )`,
        thumbnailUrl: sql<string | null>`coalesce(
          ${streamSnapshots.thumbnailUrl},
          (
            select metadata.thumbnail_url
            from stream_snapshots metadata
            where metadata.twitch_stream_id = stream_snapshot_history.twitch_stream_id
              and metadata.title is not null
              and metadata.observed_at <= stream_snapshot_history.observed_at
            order by metadata.observed_at desc, metadata.id desc
            limit 1
          )
        )`
      })
      .from(streamSnapshots)
      .where(eq(streamSnapshots.broadcasterUserId, channel.twitchUserId))
      .orderBy(desc(streamSnapshots.observedAt), desc(streamSnapshots.id))
      .limit(query.limit);

    return c.json({
      data: rows.map((row) => ({
        ...row,
        observedAt: row.observedAt.toISOString()
      }))
    });
  });

  app.get("/api/channels/:login/activity", async (c) => {
    const params = loginParamSchema.parse(c.req.param());
    const query = channelActivityQuerySchema.parse({
      days: c.req.query("days"),
      buckets: c.req.query("buckets")
    });
    const [channel] = await c
      .get("db")
      .select({
        twitchUserId: twitchUsers.twitchUserId,
        publicProfileHidden: subjectPrivacyStates.publicProfileHidden,
        trackingOptedOut: subjectPrivacyStates.trackingOptedOut
      })
      .from(twitchUsers)
      .leftJoin(subjectPrivacyStates, eq(twitchUsers.twitchUserId, subjectPrivacyStates.twitchUserId))
      .where(eq(twitchUsers.login, params.login.toLowerCase()))
      .limit(1);

    if (channel == null) {
      return c.json({ error: { code: "not_found", message: "Channel not found." } }, 404);
    }

    if (isSubjectSuppressed(channel) && !(await hasPrivilegedAccess(c))) {
      return c.json({ error: { code: "not_found", message: "Channel not found." } }, 404);
    }

    const db = c.get("db");
    const [daily, recentBuckets, totalRows] = await Promise.all([
      db
        .select({
          day: channelDailyStats.day,
          streamCount: channelDailyStats.streamCount,
          liveSeconds: channelDailyStats.liveSeconds,
          viewerCountMax: channelDailyStats.viewerCountMax,
          viewerCountAvg: channelDailyStats.viewerCountAvg,
          messageCount: channelDailyStats.messageCount,
          aggregateEngagement: channelDailyStats.aggregateEngagement
        })
        .from(channelDailyStats)
        .where(eq(channelDailyStats.broadcasterUserId, channel.twitchUserId))
        .orderBy(desc(channelDailyStats.day))
        .limit(query.days),
      db
        .select({
          twitchStreamId: channelActivityHistory.twitchStreamId,
          bucketStart: channelActivityHistory.bucketStart,
          bucketMinutes: channelActivityHistory.bucketMinutes,
          viewerCountMin: channelActivityHistory.viewerCountMin,
          viewerCountMax: channelActivityHistory.viewerCountMax,
          viewerCountAvg: channelActivityHistory.viewerCountAvg,
          messageCount: channelActivityHistory.messageCount,
          joinCount: channelActivityHistory.joinCount,
          partCount: channelActivityHistory.partCount,
          activeChatterCount: channelActivityHistory.activeChatterCount,
          eventCounts: channelActivityHistory.eventCounts
        })
        .from(channelActivityHistory)
        .where(eq(channelActivityHistory.broadcasterUserId, channel.twitchUserId))
        .orderBy(desc(channelActivityHistory.bucketStart), desc(channelActivityHistory.streamLabel), desc(channelActivityHistory.bucketMinutes))
        .limit(query.buckets),
      db
        .select({
          streamCount: sql<number>`coalesce(sum(${channelDailyStats.streamCount}), 0)::int`,
          liveSeconds: sql<number>`coalesce(sum(${channelDailyStats.liveSeconds}), 0)::int`,
          messageCount: sql<number>`coalesce(sum(${channelDailyStats.messageCount}), 0)::int`,
          viewerCountMax: sql<number | null>`max(${channelDailyStats.viewerCountMax})`,
          viewerCountAvg: sql<number | null>`round(avg(${channelDailyStats.viewerCountAvg}) filter (where ${channelDailyStats.viewerCountAvg} is not null))::int`
        })
        .from(channelDailyStats)
        .where(eq(channelDailyStats.broadcasterUserId, channel.twitchUserId))
    ]);
    const totals = totalRows[0];

    return c.json({
      data: {
        totals: {
          streamCount: totals?.streamCount ?? 0,
          liveSeconds: totals?.liveSeconds ?? 0,
          messageCount: totals?.messageCount ?? 0,
          viewerCountMax: totals?.viewerCountMax ?? null,
          viewerCountAvg: totals?.viewerCountAvg ?? null
        },
        daily,
        recentBuckets: recentBuckets.map((bucket) => ({
          ...bucket,
          bucketStart: bucket.bucketStart.toISOString()
        }))
      }
    });
  });

  app.get("/api/chatters/:login", async (c) => {
    const params = loginParamSchema.parse(c.req.param());
    const [row] = await c
      .get("db")
      .select({
        login: twitchUsers.login,
        publicProfileHidden: subjectPrivacyStates.publicProfileHidden,
        trackingOptedOut: subjectPrivacyStates.trackingOptedOut
      })
      .from(twitchUsers)
      .leftJoin(subjectPrivacyStates, eq(twitchUsers.twitchUserId, subjectPrivacyStates.twitchUserId))
      .where(eq(twitchUsers.login, params.login.toLowerCase()))
      .limit(1);

    const hasDetailAccess = await hasPrivilegedAccess(c);
    if (row != null && isSubjectSuppressed(row) && !hasDetailAccess) {
      return c.json({
        data: {
          login: row.login ?? params.login,
          publicSummary: true,
          detailAvailable: false,
          hiddenBySubjectRequest: true
        }
      });
    }

    return c.json({
      data: {
        login: row?.login ?? params.login,
        publicSummary: true,
        detailAvailable: hasDetailAccess
      }
    });
  });

  app.get("/api/me", async (c) => {
    const session = await getCurrentSession(c);
    const apiConfig = c.get("config");

    return c.json({
      data: {
        user: session?.user ?? null,
        mode: apiConfig.APP_MODE,
        authConfigured: isTwitchLoginConfigured(apiConfig)
      }
    });
  });

  app.get("/api/me/data", async (c) => {
    const session = await getCurrentSession(c);
    if (session == null) {
      return c.json({ error: { code: "unauthorized", message: "Log in with Twitch to view your data." } }, 401);
    }

    const { summary, recentMessages } = await chatterActivity(c.get("db"), session.user.twitchUserId, 100);

    return c.json({
      data: {
        user: session.user,
        summary,
        recentMessages
      }
    });
  });

  app.get("/api/me/privacy", async (c) => {
    const session = await getCurrentSession(c);
    if (session == null) {
      return c.json({ error: { code: "unauthorized", message: "Log in with Twitch to manage privacy controls." } }, 401);
    }

    const state = await getSubjectPrivacyState(c.get("db"), session.user.twitchUserId);
    const requests = await c
      .get("db")
      .select()
      .from(privacyRequests)
      .where(eq(privacyRequests.subjectTwitchUserId, session.user.twitchUserId))
      .orderBy(desc(privacyRequests.requestedAt))
      .limit(20);

    return c.json({
      data: {
        state: serializeSubjectPrivacyState(state),
        requests: requests.map(serializePrivacyRequest)
      }
    });
  });

  app.post("/api/me/privacy/requests", async (c) => {
    const session = await getCurrentSession(c);
    if (session == null) {
      return c.json({ error: { code: "unauthorized", message: "Log in with Twitch to manage privacy controls." } }, 401);
    }

    const body = privacyRequestBodySchema.parse(await readRequestBody(c));
    const now = new Date();
    const [request] = await c
      .get("db")
      .insert(privacyRequests)
      .values({
        requestType: body.requestType,
        status: "pending",
        subjectTwitchUserId: session.user.twitchUserId,
        requestedByAppUserId: session.user.appUserId,
        details: body.note == null || body.note.trim() === "" ? {} : { note: body.note.trim() },
        requestedAt: now,
        updatedAt: now
      })
      .returning();

    if (request == null) {
      return c.json({ error: { code: "privacy_request_failed", message: "Privacy request could not be recorded." } }, 500);
    }

    await c.get("db").insert(privacyRequestEvents).values({
      privacyRequestId: request.id,
      eventType: "created",
      actorAppUserId: session.user.appUserId,
      details: {},
      occurredAt: now
    });

    const completed = body.requestType === "data_deletion"
      ? null
      : await completePrivacyRequest(c.get("db"), request.id, session.user.appUserId);

    return c.json({
      data: {
        request: serializePrivacyRequest(completed ?? request),
        state: serializeSubjectPrivacyState(await getSubjectPrivacyState(c.get("db"), session.user.twitchUserId))
      }
    }, body.requestType === "data_deletion" ? 202 : 201);
  });

  app.get("/api/auth/twitch/start", (c) => {
    const apiConfig = c.get("config");
    if (!isTwitchLoginConfigured(apiConfig)) {
      return c.json({ error: { code: "not_configured", message: "Twitch OAuth is not configured." } }, 501);
    }

    const state = randomBytes(24).toString("hex");
    setCookie(c, oauthStateCookieName, state, {
      httpOnly: true,
      secure: apiConfig.COOKIE_SECURE,
      sameSite: "Lax",
      path: "/",
      maxAge: 600
    });

    const url = new URL("https://id.twitch.tv/oauth2/authorize");
    url.searchParams.set("client_id", apiConfig.TWITCH_CLIENT_ID);
    url.searchParams.set("redirect_uri", apiConfig.TWITCH_OAUTH_REDIRECT_URI);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("state", state);
    const scopes = parseScopeList(apiConfig.TWITCH_LOGIN_SCOPES);
    if (scopes.length > 0) {
      url.searchParams.set("scope", scopes.join(" "));
    }

    return c.redirect(url.toString());
  });

  app.get("/api/auth/twitch/callback", async (c) => {
    const apiConfig = c.get("config");
    const state = c.req.query("state");
    const code = c.req.query("code");
    const oauthError = c.req.query("error");
    const expectedState = getCookie(c, oauthStateCookieName);

    if (state == null || expectedState == null || state !== expectedState) {
      return redirectToOwnData(c, "invalid_state");
    }

    clearCookie(c, oauthStateCookieName, apiConfig);

    if (oauthError != null || code == null || code === "") {
      return redirectToOwnData(c, oauthError === "access_denied" ? "cancelled" : "failed");
    }

    if (!isTwitchLoginConfigured(apiConfig)) {
      return redirectToOwnData(c, "not_configured");
    }

    let oauthStage = "token_exchange";
    try {
      const token = await exchangeTwitchAuthorizationCode({
        clientId: apiConfig.TWITCH_CLIENT_ID,
        clientSecret: apiConfig.TWITCH_CLIENT_SECRET,
        code,
        redirectUri: apiConfig.TWITCH_OAUTH_REDIRECT_URI
      });
      oauthStage = "token_validation";
      const validation = await validateTwitchAccessToken(token.accessToken);

      if (validation.clientId !== apiConfig.TWITCH_CLIENT_ID || validation.userId == null) {
        return c.json({ error: { code: "invalid_twitch_token", message: "Twitch returned an invalid login token." } }, 502);
      }

      oauthStage = "user_lookup";
      const helix = new FetchHelixAdapter(apiConfig.TWITCH_CLIENT_ID);
      const usersResponse = await helix.getUsers({
        ids: [validation.userId],
        accessToken: token.accessToken
      });

      if (usersResponse.statusCode < 200 || usersResponse.statusCode >= 300) {
        return c.json({ error: { code: "twitch_user_lookup_failed", message: "Twitch user lookup failed." } }, 502);
      }

      const twitchUser = usersResponse.responseJson.data[0];
      if (twitchUser == null) {
        return c.json({ error: { code: "twitch_user_not_found", message: "Twitch user lookup did not return a user." } }, 502);
      }

      oauthStage = "twitch_user_persistence";
      const now = new Date();
      await c
        .get("db")
        .insert(twitchUsers)
        .values({
          twitchUserId: twitchUser.id,
          login: twitchUser.login,
          displayName: twitchUser.display_name,
          accountType: twitchUser.type,
          broadcasterType: twitchUser.broadcaster_type,
          description: twitchUser.description,
          profileImageUrl: twitchUser.profile_image_url,
          offlineImageUrl: twitchUser.offline_image_url,
          twitchCreatedAt: new Date(twitchUser.created_at),
          lastSeenAt: now,
          lastMetadataRefreshAt: now,
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: twitchUsers.twitchUserId,
          set: {
            login: twitchUser.login,
            displayName: twitchUser.display_name,
            accountType: twitchUser.type,
            broadcasterType: twitchUser.broadcaster_type,
            description: twitchUser.description,
            profileImageUrl: twitchUser.profile_image_url,
            offlineImageUrl: twitchUser.offline_image_url,
            twitchCreatedAt: new Date(twitchUser.created_at),
            lastSeenAt: now,
            lastMetadataRefreshAt: now,
            updatedAt: now
          }
        });

      oauthStage = "admin_grant_persistence";
      await persistConfiguredAdminGrant(c.get("db"), apiConfig, {
        twitchUserId: twitchUser.id,
        login: twitchUser.login
      }, now);

      oauthStage = "app_user_persistence";
      const [appUser] = await c
        .get("db")
        .insert(appUsers)
        .values({
          twitchUserId: twitchUser.id,
          lastLoginAt: now,
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: appUsers.twitchUserId,
          set: {
            lastLoginAt: now,
            updatedAt: now
          }
        })
        .returning({
          id: appUsers.id,
          isAdmin: appUsers.isAdmin
        });

      if (appUser == null) {
        return c.json({ error: { code: "app_user_persistence_failed", message: "Login could not be persisted." } }, 500);
      }

      oauthStage = "oauth_account_persistence";
      const tokenExpiresAt = new Date(now.getTime() + token.expiresInSeconds * 1000);
      await c
        .get("db")
        .insert(oauthAccounts)
        .values({
          appUserId: appUser.id,
          provider: "twitch",
          providerUserId: twitchUser.id,
          scopes: token.scopes,
          encryptedAccessToken: encryptSecret(token.accessToken, apiConfig.SESSION_SECRET),
          encryptedRefreshToken: token.refreshToken == null ? null : encryptSecret(token.refreshToken, apiConfig.SESSION_SECRET),
          expiresAt: tokenExpiresAt,
          lastValidatedAt: now,
          refreshStatus: "valid",
          latestError: null,
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: [oauthAccounts.provider, oauthAccounts.providerUserId],
          set: {
            appUserId: appUser.id,
            scopes: token.scopes,
            encryptedAccessToken: encryptSecret(token.accessToken, apiConfig.SESSION_SECRET),
            encryptedRefreshToken: token.refreshToken == null ? null : encryptSecret(token.refreshToken, apiConfig.SESSION_SECRET),
            expiresAt: tokenExpiresAt,
            lastValidatedAt: now,
            refreshStatus: "valid",
            latestError: null,
            updatedAt: now
          }
        });

      oauthStage = "session_persistence";
      const sessionToken = randomBytes(32).toString("base64url");
      const sessionIdHash = hashSessionToken(sessionToken, apiConfig.SESSION_SECRET);
      const sessionMaxAgeSeconds = apiConfig.SESSION_TTL_DAYS * 24 * 60 * 60;
      await c.get("db").insert(sessions).values({
        sessionIdHash,
        appUserId: appUser.id,
        expiresAt: new Date(now.getTime() + sessionMaxAgeSeconds * 1000),
        lastSeenAt: now,
        updatedAt: now
      });

      oauthStage = "session_cookie";
      setCookie(c, sessionCookieName, sessionToken, {
        httpOnly: true,
        secure: apiConfig.COOKIE_SECURE,
        sameSite: "Lax",
        path: "/",
        maxAge: sessionMaxAgeSeconds
      });
      return c.redirect(new URL("/me", apiConfig.PUBLIC_WEB_URL).toString());
    } catch (error) {
      const errorType = error instanceof Error ? error.name : typeof error;
      const errorCode = typeof error === "object"
        && error != null
        && "code" in error
        && typeof error.code === "string"
        ? error.code
        : undefined;
      const statusCode = error instanceof TwitchAuthError ? error.statusCode : undefined;
      const validationIssues = error instanceof z.ZodError
        ? error.issues.map((issue) => ({ path: issue.path.map(String).join("."), code: issue.code }))
        : undefined;
      console.error(JSON.stringify({
        level: "error",
        message: "twitch login callback failed",
        stage: oauthStage,
        errorType,
        errorCode,
        statusCode,
        validationIssues
      }));
      return redirectToOwnData(c, "failed");
    }
  });

  app.post("/api/auth/logout", async (c) => {
    const apiConfig = c.get("config");
    const sessionToken = getCookie(c, sessionCookieName);
    if (sessionToken != null && sessionToken !== "") {
      const now = new Date();
      await c
        .get("db")
        .update(sessions)
        .set({ revokedAt: now, updatedAt: now })
        .where(eq(sessions.sessionIdHash, hashSessionToken(sessionToken, apiConfig.SESSION_SECRET)));
    }

    clearCookie(c, sessionCookieName, apiConfig);

    if (c.req.header("accept")?.includes("text/html") === true) {
      return c.redirect(new URL("/", apiConfig.PUBLIC_WEB_URL).toString(), 303);
    }

    return c.json({ data: { ok: true } });
  });

  app.get("/api/internal/messages", requireAdmin, async (c) => {
    const query = messageArchiveQuerySchema.parse({
      page: c.req.query("page"),
      q: c.req.query("q") ?? ""
    });
    const db = c.get("db");
    const searchPattern = query.q === "" ? null : `%${escapeLikePattern(query.q)}%`;
    const searchCondition = searchPattern == null
      ? undefined
      : or(
          ilike(chatMessages.chatterLogin, searchPattern),
          ilike(chatMessages.rawText, searchPattern),
          ilike(twitchUsers.login, searchPattern),
          ilike(twitchUsers.displayName, searchPattern),
          ilike(streamSessions.twitchStreamId, searchPattern),
          ilike(streamSessions.latestTitle, searchPattern)
        );

    // Count messages per identity without expanding archive metadata. Stream
    // and channel keys are constant within a block. Ignore empty blocks.
    const [summary] = (await db.execute<{
      messageCount: number; chatterCount: number; channelCount: number; streamCount: number;
    }>(sql`
      with identities as (
        select chatter_user_id,chatter_login from chat_message_records
        union all
        select chatter_user_id,chatter_login from chat_archive_entries
      ), people as (
        select coalesce(chatter_user_id,encode_external_key(chatter_login)) as subject,count(*) as messages
        from identities group by subject
      ), broadcasts as (
        select distinct broadcaster_user_id,twitch_stream_id from chat_message_records
        union all
        select broadcaster_user_id,twitch_stream_id from chat_archive_blocks b
        where exists (select 1 from chat_archive_entries e where e.block_id=b.id)
      )
      select coalesce(sum(messages),0)::int as "messageCount",count(subject)::int as "chatterCount",
        (select count(distinct broadcaster_user_id)::int from broadcasts) as "channelCount",
        (select count(distinct twitch_stream_id)::int from broadcasts) as "streamCount"
      from people
    `)).rows;

    const [matches] = searchCondition == null ? [{ count: summary?.messageCount ?? 0 }] : await db
      .select({ count: sql<number>`count(*)::int` })
      .from(chatMessages)
      .leftJoin(twitchUsers, eq(chatMessages.broadcasterUserId, userStorageKey))
      .leftJoin(streamSessions, eq(chatMessages.twitchStreamId, streamStorageKey))
      .where(searchCondition);

    const totalMatches = matches?.count ?? 0;
    const totalPages = Math.max(1, Math.ceil(totalMatches / messageArchivePageSize));
    const page = Math.min(query.page, totalPages);
    const pageCondition = searchCondition ?? livePageFloor(page * messageArchivePageSize);
    const messages = await db
      .select({
        messageId: chatMessages.twitchMessageId,
        chatterUserId: chatMessages.chatterUserId,
        chatterLogin: chatMessages.chatterLogin,
        broadcasterUserId: chatMessages.broadcasterUserId,
        broadcasterLogin: twitchUsers.login,
        broadcasterDisplayName: twitchUsers.displayName,
        twitchStreamId: chatMessages.twitchStreamId,
        streamTitle: streamSessions.latestTitle,
        streamStartedAt: streamSessions.startedAt,
        sentAt: chatMessages.sentAt,
        receivedAt: chatMessages.receivedAt,
        rawText: chatMessages.rawText,
        source: chatMessages.source,
        messageType: chatMessages.messageType,
        deletedAt: chatMessages.deletedAt,
        clearedAt: chatMessages.clearedAt
      })
      .from(chatMessages)
      .leftJoin(twitchUsers, eq(chatMessages.broadcasterUserId, userStorageKey))
      .leftJoin(streamSessions, eq(chatMessages.twitchStreamId, streamStorageKey))
      .where(pageCondition)
      .orderBy(desc(chatMessages.receivedAt), desc(chatMessages.twitchMessageId))
      .limit(messageArchivePageSize)
      .offset((page - 1) * messageArchivePageSize);

    return c.json({
      data: {
        summary: {
          messageCount: summary?.messageCount ?? 0,
          chatterCount: summary?.chatterCount ?? 0,
          channelCount: summary?.channelCount ?? 0,
          streamCount: summary?.streamCount ?? 0
        },
        messages: messages.map((message) => ({
          ...message,
          streamStartedAt: toIso(message.streamStartedAt),
          sentAt: toIso(message.sentAt),
          receivedAt: message.receivedAt.toISOString(),
          deletedAt: toIso(message.deletedAt),
          clearedAt: toIso(message.clearedAt)
        })),
        pagination: {
          page,
          pageSize: messageArchivePageSize,
          totalMatches,
          totalPages
        },
        query: query.q
      }
    });
  });

  app.get("/api/internal/ingestion", requireAdmin, async (c) => {
    const [assignmentCount] = await c
      .get("db")
      .select({ count: sql<number>`count(*)::int` })
      .from(chatAssignments)
      .where(inArray(chatAssignments.status, [...activeChatAssignmentStatuses]));

    const heartbeats = await c.get("db").select().from(workerHeartbeats).limit(50);
    const recentRuns = await c.get("db").select().from(ingestionRuns).orderBy(desc(ingestionRuns.startedAt)).limit(20);
    const subscriptionStatuses = await c
      .get("db")
      .select({
        status: eventsubSubscriptions.status,
        desired: eventsubSubscriptions.isDesired,
        count: sql<number>`count(*)::int`
      })
      .from(eventsubSubscriptions)
      .groupBy(eventsubSubscriptions.status, eventsubSubscriptions.isDesired);

    return c.json({
      data: {
        mode: c.get("config").APP_MODE,
        workerHeartbeats: heartbeats.map((heartbeat) => ({
          workerName: heartbeat.workerName,
          loopName: heartbeat.loopName,
          status: heartbeat.status,
          lastHeartbeatAt: heartbeat.lastHeartbeatAt.toISOString()
        })),
        activeAssignments: assignmentCount?.count ?? 0,
        recentRuns: recentRuns.map((run) => ({
          jobType: run.jobType,
          status: run.status,
          startedAt: run.startedAt.toISOString(),
          finishedAt: run.finishedAt?.toISOString() ?? null
        })),
        eventSubSubscriptions: subscriptionStatuses
      }
    });
  });

  app.get("/api/internal/bot-accounts", requireAdmin, async (c) => {
    const apiConfig = c.get("config");
    const accounts = await c.get("db").select().from(botAccounts).orderBy(desc(botAccounts.updatedAt)).limit(100);
    const accountIds = accounts.map((account) => account.id);
    const tokens =
      accountIds.length === 0
        ? []
        : await c
            .get("db")
            .select({
              id: botAccountTokens.id,
              botAccountId: botAccountTokens.botAccountId,
              scopes: botAccountTokens.scopes,
              expiresAt: botAccountTokens.expiresAt,
              lastValidatedAt: botAccountTokens.lastValidatedAt,
              refreshStatus: botAccountTokens.refreshStatus,
              updatedAt: botAccountTokens.updatedAt,
              encryptedAccessToken: botAccountTokens.encryptedAccessToken,
              encryptedRefreshToken: botAccountTokens.encryptedRefreshToken
            })
            .from(botAccountTokens)
            .where(inArray(botAccountTokens.botAccountId, accountIds))
            .orderBy(desc(botAccountTokens.updatedAt));
    const failedAssignments =
      accountIds.length === 0
        ? []
        : await c
            .get("db")
            .select({
              botAccountId: chatAssignments.botAccountId,
              broadcasterUserId: chatAssignments.broadcasterUserId,
              broadcasterLogin: twitchUsers.login,
              broadcasterDisplayName: twitchUsers.displayName,
              latestError: chatAssignments.latestError,
              detectedAt: chatAssignments.updatedAt
            })
            .from(chatAssignments)
            .leftJoin(twitchUsers, eq(chatAssignments.broadcasterUserId, twitchUsers.twitchUserId))
            .where(and(
              inArray(chatAssignments.botAccountId, accountIds),
              eq(chatAssignments.status, "failed")
            ))
            .orderBy(desc(chatAssignments.updatedAt));

    const latestTokenByAccount = new Map<string, (typeof tokens)[number]>();
    for (const token of tokens) {
      if (!latestTokenByAccount.has(token.botAccountId)) {
        latestTokenByAccount.set(token.botAccountId, token);
      }
    }
    const blockedChannelsByAccount = new Map<string, typeof failedAssignments>();
    const seenBlocks = new Set<string>();
    for (const assignment of failedAssignments) {
      if (!isPermanentAssignmentError(assignment.latestError)) {
        continue;
      }
      const identity = `${assignment.botAccountId}:${assignment.broadcasterUserId}`;
      if (seenBlocks.has(identity)) {
        continue;
      }
      seenBlocks.add(identity);
      const accountBlocks = blockedChannelsByAccount.get(assignment.botAccountId) ?? [];
      accountBlocks.push(assignment);
      blockedChannelsByAccount.set(assignment.botAccountId, accountBlocks);
    }

    return c.json({
      data: accounts.map((account) => {
        const token = latestTokenByAccount.get(account.id);
        const usesEnvToken = account.login === apiConfig.TWITCH_BOT_LOGIN.trim().toLowerCase()
          && apiConfig.TWITCH_BOT_ACCESS_TOKEN !== "";
        const tokenFailure = token?.refreshStatus === "decrypt_failed" || token?.refreshStatus === "refresh_failed";
        const tokenCanRefresh = token?.encryptedRefreshToken != null
          && apiConfig.TWITCH_CLIENT_ID !== ""
          && apiConfig.TWITCH_CLIENT_SECRET !== "";
        const tokenIsCurrent = token?.expiresAt == null || token.expiresAt > new Date();
        const hasUsableCredentials = usesEnvToken || (
          token?.encryptedAccessToken != null
          && !tokenFailure
          && (tokenIsCurrent || tokenCanRefresh)
        );
        const effectiveCapacity = account.enabled
          && hasUsableCredentials
          && account.healthStatus !== "irc_unavailable"
          ? account.maxJoinedRooms
          : 0;
        return {
          ...account,
          effectiveCapacity,
          blockedChannels: (blockedChannelsByAccount.get(account.id) ?? []).map((assignment) => ({
            broadcasterUserId: assignment.broadcasterUserId,
            broadcasterLogin: assignment.broadcasterLogin,
            broadcasterDisplayName: assignment.broadcasterDisplayName,
            reason: assignment.latestError,
            scope: getPermanentAssignmentErrorScope(assignment.latestError),
            detectedAt: assignment.detectedAt.toISOString()
          })),
          token:
            token == null
              ? null
              : {
                  id: token.id,
                  scopes: token.scopes,
                  expiresAt: toIso(token.expiresAt),
                  lastValidatedAt: toIso(token.lastValidatedAt),
                  refreshStatus: token.refreshStatus,
                  updatedAt: token.updatedAt.toISOString(),
                  hasAccessToken: token.encryptedAccessToken != null,
                  hasRefreshToken: token.encryptedRefreshToken != null
                }
        };
      })
    });
  });

  app.post(
    "/api/internal/bot-accounts/:botAccountId/blocked-channels/:broadcasterUserId/retry",
    requireAdmin,
    async (c) => {
      const params = botChannelBlockParamSchema.parse(c.req.param());
      const retriedAssignments = await createChatAssignmentControl(c.get("db")).retryPermanentBlock({
        botAccountId: params.botAccountId,
        broadcasterUserId: params.broadcasterUserId,
        observedAt: new Date()
      });

      if (c.req.header("accept")?.includes("text/html")) {
        return c.redirect(new URL("/internal/bot-accounts", c.get("config").PUBLIC_WEB_URL).toString(), 303);
      }
      return c.json({ data: { retriedAssignments } });
    }
  );

  app.get("/api/internal/bot-accounts/oauth/start", requireAdmin, (c) => {
    const apiConfig = c.get("config");
    if (
      apiConfig.TWITCH_CLIENT_ID === "" ||
      apiConfig.TWITCH_CLIENT_SECRET === "" ||
      apiConfig.TWITCH_BOT_OAUTH_REDIRECT_URI == null ||
      apiConfig.TWITCH_BOT_OAUTH_REDIRECT_URI === ""
    ) {
      return c.json({ error: { code: "not_configured", message: "Bot OAuth is not configured." } }, 501);
    }

    const state = randomBytes(24).toString("hex");
    setCookie(c, botOauthStateCookieName, state, {
      httpOnly: true,
      secure: apiConfig.COOKIE_SECURE,
      sameSite: "Lax",
      path: "/",
      maxAge: 600
    });

    const url = new URL("https://id.twitch.tv/oauth2/authorize");
    url.searchParams.set("client_id", apiConfig.TWITCH_CLIENT_ID);
    url.searchParams.set("redirect_uri", apiConfig.TWITCH_BOT_OAUTH_REDIRECT_URI);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("state", state);
    url.searchParams.set("force_verify", "true");
    const scopes = parseScopeList(apiConfig.TWITCH_BOT_SCOPES);
    if (scopes.length > 0) {
      url.searchParams.set("scope", scopes.join(" "));
    }

    return c.redirect(url.toString());
  });

  app.get("/api/internal/bot-accounts/oauth/callback", requireAdmin, async (c) => {
    const apiConfig = c.get("config");
    const state = c.req.query("state");
    const code = c.req.query("code");
    const expectedState = getCookie(c, botOauthStateCookieName);

    if (state == null || expectedState == null || state !== expectedState) {
      return c.json({ error: { code: "invalid_oauth_state", message: "OAuth state validation failed." } }, 400);
    }

    if (code == null || code === "") {
      return c.json({ error: { code: "missing_oauth_code", message: "OAuth callback is missing a code." } }, 400);
    }

    if (
      apiConfig.TWITCH_CLIENT_ID === "" ||
      apiConfig.TWITCH_CLIENT_SECRET === "" ||
      apiConfig.TWITCH_BOT_OAUTH_REDIRECT_URI == null ||
      apiConfig.TWITCH_BOT_OAUTH_REDIRECT_URI === ""
    ) {
      return c.json({ error: { code: "not_configured", message: "Bot OAuth is not configured." } }, 501);
    }

    try {
      const token = await exchangeTwitchAuthorizationCode({
        clientId: apiConfig.TWITCH_CLIENT_ID,
        clientSecret: apiConfig.TWITCH_CLIENT_SECRET,
        code,
        redirectUri: apiConfig.TWITCH_BOT_OAUTH_REDIRECT_URI
      });
      const validation = await validateTwitchAccessToken(token.accessToken);

      if (validation.clientId !== apiConfig.TWITCH_CLIENT_ID || validation.userId == null || validation.login == null) {
        return c.json({ error: { code: "invalid_twitch_token", message: "Twitch returned an invalid bot token." } }, 502);
      }

      const helix = new FetchHelixAdapter(apiConfig.TWITCH_CLIENT_ID);
      const usersResponse = await helix.getUsers({
        ids: [validation.userId],
        accessToken: token.accessToken
      });

      if (usersResponse.statusCode < 200 || usersResponse.statusCode >= 300) {
        return c.json({ error: { code: "twitch_user_lookup_failed", message: "Twitch user lookup failed." } }, 502);
      }

      const twitchUser = usersResponse.responseJson.data[0];
      if (twitchUser == null) {
        return c.json({ error: { code: "twitch_user_not_found", message: "Twitch user lookup did not return a user." } }, 502);
      }

      const now = new Date();
      await c
        .get("db")
        .insert(twitchUsers)
        .values({
          twitchUserId: twitchUser.id,
          login: twitchUser.login,
          displayName: twitchUser.display_name,
          accountType: twitchUser.type,
          broadcasterType: twitchUser.broadcaster_type,
          description: twitchUser.description,
          profileImageUrl: twitchUser.profile_image_url,
          offlineImageUrl: twitchUser.offline_image_url,
          twitchCreatedAt: new Date(twitchUser.created_at),
          lastSeenAt: now,
          lastMetadataRefreshAt: now,
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: twitchUsers.twitchUserId,
          set: {
            login: twitchUser.login,
            displayName: twitchUser.display_name,
            accountType: twitchUser.type,
            broadcasterType: twitchUser.broadcaster_type,
            description: twitchUser.description,
            profileImageUrl: twitchUser.profile_image_url,
            offlineImageUrl: twitchUser.offline_image_url,
            twitchCreatedAt: new Date(twitchUser.created_at),
            lastSeenAt: now,
            lastMetadataRefreshAt: now,
            updatedAt: now
          }
        });

      const [bot] = await c
        .get("db")
        .insert(botAccounts)
        .values({
          twitchUserId: twitchUser.id,
          login: twitchUser.login,
          enabled: true,
          maxJoinedRooms: apiConfig.DEFAULT_BOT_JOIN_CAPACITY,
          joinRatePer10Seconds: apiConfig.DEFAULT_BOT_JOIN_RATE_PER_10_SECONDS,
          healthStatus: "ok",
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: botAccounts.login,
          set: {
            twitchUserId: twitchUser.id,
            enabled: true,
            maxJoinedRooms: apiConfig.DEFAULT_BOT_JOIN_CAPACITY,
            joinRatePer10Seconds: apiConfig.DEFAULT_BOT_JOIN_RATE_PER_10_SECONDS,
            healthStatus: "ok",
            updatedAt: now
          }
        })
        .returning({ id: botAccounts.id });

      if (bot == null) {
        return c.json({ error: { code: "bot_account_persistence_failed", message: "Bot account could not be persisted." } }, 500);
      }

      await c
        .get("db")
        .update(botAccountTokens)
        .set({
          refreshStatus: "superseded",
          updatedAt: now
        })
        .where(eq(botAccountTokens.botAccountId, bot.id));

      await c.get("db").insert(botAccountTokens).values({
        botAccountId: bot.id,
        scopes: token.scopes,
        encryptedAccessToken: encryptSecret(token.accessToken, apiConfig.SESSION_SECRET),
        encryptedRefreshToken: token.refreshToken == null ? null : encryptSecret(token.refreshToken, apiConfig.SESSION_SECRET),
        expiresAt: new Date(now.getTime() + token.expiresInSeconds * 1000),
        lastValidatedAt: now,
        refreshStatus: "valid",
        updatedAt: now
      });

      clearCookie(c, botOauthStateCookieName, apiConfig);
      return c.redirect(new URL("/internal/bot-accounts", apiConfig.PUBLIC_WEB_URL).toString());
    } catch {
      return c.json({ error: { code: "twitch_bot_oauth_failed", message: "Twitch bot login failed." } }, 502);
    }
  });

  app.get("/api/internal/chat-assignments", requireAdmin, async (c) => {
    const rows = await c.get("db").select().from(chatAssignments).orderBy(desc(chatAssignments.updatedAt)).limit(200);
    return c.json({ data: rows });
  });

  app.get("/api/internal/rate-limits", requireAdmin, async (c) => {
    const rows = await c.get("db").select().from(rateLimitObservations).orderBy(desc(rateLimitObservations.observedAt)).limit(200);
    return c.json({ data: rows });
  });

  app.get("/api/internal/eventsub-subscriptions", requireAdmin, async (c) => {
    const rows = await c
      .get("db")
      .select()
      .from(eventsubSubscriptions)
      .orderBy(desc(eventsubSubscriptions.updatedAt))
      .limit(500);
    return c.json({ data: rows });
  });

  app.get("/api/internal/privacy-requests", requireAdmin, async (c) => {
    const rows = await c
      .get("db")
      .select({
        request: privacyRequests,
        subjectLogin: twitchUsers.login,
        subjectDisplayName: twitchUsers.displayName
      })
      .from(privacyRequests)
      .leftJoin(twitchUsers, eq(privacyRequests.subjectTwitchUserId, twitchUsers.twitchUserId))
      .orderBy(desc(privacyRequests.requestedAt))
      .limit(200);

    return c.json({
      data: rows.map((row) => ({
        ...serializePrivacyRequest(row.request),
        subjectLogin: row.subjectLogin,
        subjectDisplayName: row.subjectDisplayName
      }))
    });
  });

  app.post("/api/internal/privacy-requests/:requestId/complete", requireAdmin, async (c) => {
    const params = privacyRequestParamSchema.parse(c.req.param());
    const session = await getCurrentSession(c);
    const request = await completePrivacyRequest(c.get("db"), params.requestId, session?.user.appUserId ?? null);

    if (request == null) {
      return c.json({ error: { code: "not_found", message: "Privacy request not found." } }, 404);
    }

    return c.json({ data: serializePrivacyRequest(request) });
  });

  app.get("/api/internal/errors", requireAdmin, async (c) => {
    const rows = await c.get("db").select().from(eventProcessingFailures).orderBy(desc(eventProcessingFailures.createdAt)).limit(200);
    return c.json({ data: rows });
  });

  app.get("/api/private/chatters/:login", requireInternal, async (c) => {
    const params = loginParamSchema.parse(c.req.param());
    const db = c.get("db");
    const [chatter] = await db
      .select(userFields)
      .from(twitchUsers)
      .where(eq(twitchUsers.login, params.login.toLowerCase()))
      .limit(1);

    if (chatter == null) {
      return c.json({ error: { code: "not_found", message: "Chatter not found." } }, 404);
    }

    const { summary, recentMessages } = await chatterActivity(db, chatter.twitchUserId, 500);

    const membershipEvents = await db
      .select({
        id: chatMembershipEvents.id,
        eventType: chatMembershipEvents.eventType,
        source: chatMembershipEvents.source,
        confidence: chatMembershipEvents.confidence,
        broadcasterUserId: chatMembershipEvents.broadcasterUserId,
        broadcasterLogin: twitchUsers.login,
        broadcasterDisplayName: twitchUsers.displayName,
        twitchStreamId: chatMembershipEvents.twitchStreamId,
        eventAt: chatMembershipEvents.eventAt,
        receivedAt: chatMembershipEvents.receivedAt
      })
      .from(chatMembershipEvents)
      .leftJoin(twitchUsers, eq(chatMembershipEvents.broadcasterUserId, twitchUsers.twitchUserId))
      .where(or(eq(chatMembershipEvents.chatterUserId, chatter.twitchUserId), eq(chatMembershipEvents.chatterLogin, chatter.login ?? params.login.toLowerCase())))
      .orderBy(desc(chatMembershipEvents.receivedAt))
      .limit(300);

    const membershipTotals = (await db.execute(sql`
      with facts as (
        select c.broadcaster_user_id,d.join_count+d.part_count as appearances,
          d.matched_milliseconds,d.estimated_milliseconds,d.last_observed_at
        from membership_for_subject(${chatter.twitchUserId},${chatter.login ?? params.login.toLowerCase()}) d
        join membership_event_contexts c on c.id=d.context_id
        union all
        select broadcaster_user_id,1,0::bigint,0::bigint,received_at from chat_membership_events
        where chatter_user_id=${chatter.twitchUserId}
          or (chatter_user_id is null and chatter_login=${chatter.login ?? params.login.toLowerCase()})
      ) select f.broadcaster_user_id as "broadcasterUserId",u.login as "broadcasterLogin",
        u.display_name as "broadcasterDisplayName",sum(f.appearances)::float8 as appearances,
        sum(f.matched_milliseconds)::float8/3600000 as "matchedHours",
        sum(f.estimated_milliseconds)::float8/3600000 as "estimatedHours",max(f.last_observed_at) as "lastObservedAt"
      from facts f join twitch_users u on u.twitch_user_id=f.broadcaster_user_id
      group by f.broadcaster_user_id,u.login,u.display_name
      order by appearances desc,f.broadcaster_user_id limit 100
    `)).rows;

    const presenceObservations = await db
      .select({
        id: chatPresenceObservations.id,
        broadcasterUserId: chatPresenceObservations.broadcasterUserId,
        broadcasterLogin: twitchUsers.login,
        broadcasterDisplayName: twitchUsers.displayName,
        twitchStreamId: chatPresenceObservations.twitchStreamId,
        observedAt: chatPresenceObservations.observedAt,
        source: chatPresenceObservations.source,
        confidence: chatPresenceObservations.confidence
      })
      .from(chatPresenceObservations)
      .leftJoin(twitchUsers, eq(chatPresenceObservations.broadcasterUserId, twitchUsers.twitchUserId))
      .where(or(eq(chatPresenceObservations.chatterUserId, chatter.twitchUserId), eq(chatPresenceObservations.chatterLogin, chatter.login ?? params.login.toLowerCase())))
      .orderBy(desc(chatPresenceObservations.observedAt))
      .limit(300);

    return c.json({
      data: {
        user: chatter,
        privateMvpProfile: true,
        membershipTotals,
        summary,
        recentMessages,
        membershipEvents: membershipEvents.map((event) => ({
          ...event,
          eventAt: toIso(event.eventAt),
          receivedAt: event.receivedAt.toISOString()
        })),
        presenceObservations: presenceObservations.map((observation) => ({
          ...observation,
          observedAt: observation.observedAt.toISOString()
        }))
      }
    });
  });

  app.get("/api/private/streams/:streamId/raw", requireInternal, async (c) => {
    const params = streamParamSchema.parse(c.req.param());
    const db = c.get("db");
    const [stream] = await db
      .select({
        twitchStreamId: streamSessions.twitchStreamId,
        broadcasterUserId: streamSessions.broadcasterUserId,
        broadcasterLogin: twitchUsers.login,
        broadcasterDisplayName: twitchUsers.displayName,
        startedAt: streamSessions.startedAt,
        endedAt: streamSessions.endedAt,
        latestTitle: streamSessions.latestTitle,
        latestCategoryName: streamSessions.latestCategoryName,
        language: streamSessions.language
      })
      .from(streamSessions)
      .leftJoin(twitchUsers, eq(streamSessions.broadcasterUserId, twitchUsers.twitchUserId))
      .where(eq(streamSessions.twitchStreamId, params.streamId))
      .limit(1);

    if (stream == null) {
      return c.json({ error: { code: "not_found", message: "Stream not found." } }, 404);
    }

    const messages = await db
      .select({
        messageId: chatMessages.twitchMessageId,
        chatterUserId: chatMessages.chatterUserId,
        chatterLogin: chatMessages.chatterLogin,
        chatterDisplayName: twitchUsers.displayName,
        sentAt: chatMessages.sentAt,
        receivedAt: chatMessages.receivedAt,
        rawText: chatMessages.rawText,
        source: chatMessages.source,
        messageType: chatMessages.messageType,
        rawIrcMessageId: rawIrcMessages.id,
        rawIrcCommand: rawIrcMessages.parsedCommand
      })
      .from(chatMessages)
      .leftJoin(twitchUsers, eq(chatMessages.chatterUserId, userStorageKey))
      .leftJoin(rawIrcMessages, eq(chatMessages.rawIrcMessageId, rawIrcMessages.id))
      .where(eq(chatMessages.twitchStreamId, params.streamId))
      .orderBy(desc(chatMessages.receivedAt))
      .limit(1000);

    const membershipEvents = await db
      .select({
        id: chatMembershipEvents.id,
        eventType: chatMembershipEvents.eventType,
        source: chatMembershipEvents.source,
        confidence: chatMembershipEvents.confidence,
        chatterUserId: chatMembershipEvents.chatterUserId,
        chatterLogin: chatMembershipEvents.chatterLogin,
        eventAt: chatMembershipEvents.eventAt,
        receivedAt: chatMembershipEvents.receivedAt,
        rawIrcMessageId: rawIrcMessages.id,
        rawIrcCommand: rawIrcMessages.parsedCommand
      })
      .from(chatMembershipEvents)
      .leftJoin(rawIrcMessages, eq(chatMembershipEvents.rawIrcMessageId, rawIrcMessages.id))
      .where(eq(chatMembershipEvents.twitchStreamId, params.streamId))
      .orderBy(desc(chatMembershipEvents.receivedAt))
      .limit(200);

    const rawLines = await readRawIrcLines(db, [...messages, ...membershipEvents]
      .flatMap((row) => row.rawIrcMessageId == null ? [] : [row.rawIrcMessageId]));

    const presenceSnapshots = await db
      .select({
        id: chatPresenceSnapshots.id,
        source: chatPresenceSnapshots.source,
        confidence: chatPresenceSnapshots.confidence,
        sampledAt: chatPresenceSnapshots.sampledAt,
        chatterCount: chatPresenceSnapshots.chatterCount,
        pageCount: chatPresenceSnapshots.pageCount,
        requestStatus: chatPresenceSnapshots.requestStatus,
        latestError: chatPresenceSnapshots.latestError
      })
      .from(chatPresenceSnapshots)
      .where(eq(chatPresenceSnapshots.twitchStreamId, params.streamId))
      .orderBy(desc(chatPresenceSnapshots.sampledAt))
      .limit(50);

    const presenceObservations = await db
      .select({
        id: chatPresenceObservations.id,
        chatterUserId: chatPresenceObservations.chatterUserId,
        chatterLogin: chatPresenceObservations.chatterLogin,
        chatterDisplayName: chatPresenceObservations.chatterDisplayName,
        observedAt: chatPresenceObservations.observedAt,
        source: chatPresenceObservations.source,
        confidence: chatPresenceObservations.confidence
      })
      .from(chatPresenceObservations)
      .where(eq(chatPresenceObservations.twitchStreamId, params.streamId))
      .orderBy(desc(chatPresenceObservations.observedAt))
      .limit(500);

    const events = await db
      .select({
        id: channelEvents.id,
        eventType: channelEvents.eventType,
        actorUserId: channelEvents.actorUserId,
        occurredAt: channelEvents.occurredAt,
        source: channelEvents.source,
        sourceEventId: channelEvents.sourceEventId,
        rawEventsubEventId: rawEventsubEvents.id,
        rawEventsubPayload: rawEventsubEvents.payload
      })
      .from(channelEvents)
      .leftJoin(rawEventsubEvents, eq(channelEvents.rawEventsubEventId, rawEventsubEvents.id))
      .where(eq(channelEvents.twitchStreamId, params.streamId))
      .orderBy(desc(channelEvents.occurredAt))
      .limit(100);

    return c.json({
      data: {
        stream: {
          ...stream,
          startedAt: stream.startedAt.toISOString(),
          endedAt: toIso(stream.endedAt)
        },
        messages: messages.map((message) => ({
          ...message,
          rawIrcLine: message.rawIrcMessageId == null ? null : rawLines.get(message.rawIrcMessageId) ?? null,
          sentAt: toIso(message.sentAt),
          receivedAt: message.receivedAt.toISOString()
        })),
        membershipEvents: membershipEvents.map((event) => ({
          ...event,
          rawIrcLine: event.rawIrcMessageId == null ? null : rawLines.get(event.rawIrcMessageId) ?? null,
          eventAt: toIso(event.eventAt),
          receivedAt: event.receivedAt.toISOString()
        })),
        presenceSnapshots: presenceSnapshots.map((snapshot) => ({
          ...snapshot,
          sampledAt: snapshot.sampledAt.toISOString()
        })),
        presenceObservations: presenceObservations.map((observation) => ({
          ...observation,
          observedAt: observation.observedAt.toISOString()
        })),
        events: events.map((event) => ({
          ...event,
          occurredAt: event.occurredAt.toISOString()
        }))
      }
    });
  });

  app.post("/api/webhooks/twitch/eventsub", async (c) => {
    const rawBody = await c.req.text();
    const headers = c.req.raw.headers;
    const signature = headers.get(eventSubHeaders.messageSignature);
    const messageId = headers.get(eventSubHeaders.messageId);
    const messageTimestamp = headers.get(eventSubHeaders.messageTimestamp);

    if (signature == null || messageId == null || messageTimestamp == null) {
      return c.json({ error: { code: "missing_signature_headers", message: "EventSub signature headers are required." } }, 403);
    }

    const verified = verifyEventSubSignature({
      secret: c.get("config").TWITCH_EVENTSUB_SECRET,
      messageId,
      messageTimestamp,
      rawBody,
      signature
    });
    if (!verified) {
      return c.json({ error: { code: "invalid_signature", message: "EventSub signature validation failed." } }, 403);
    }
    if (!isEventSubMessageTimestampFresh(messageTimestamp)) {
      return c.json({ error: { code: "stale_message", message: "EventSub message timestamp is outside the accepted window." } }, 403);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody) as unknown;
    } catch {
      return c.json({ error: { code: "invalid_payload", message: "EventSub payload must be valid JSON." } }, 400);
    }

    const envelope = createEventSubEnvelope(headers, payload);
    await c
      .get("db")
      .insert(rawEventsubEvents)
      .values({
        twitchMessageId: envelope.messageId,
        twitchEventId: extractEventId(payload),
        subscriptionId: extractSubscriptionId(payload),
        eventType: envelope.subscriptionType ?? "unknown",
        eventVersion: envelope.subscriptionVersion,
        messageType: envelope.messageType,
        payload,
        receivedAt: envelope.receivedAt,
        processingStatus: envelope.messageType === "webhook_callback_verification" ? "ignored" : "pending"
      })
      .onConflictDoNothing({
        target: rawEventsubEvents.twitchMessageId
      });

    if (envelope.messageType === "webhook_callback_verification" && isChallengePayload(payload)) {
      return c.text(payload.challenge);
    }

    return c.body(null, 204);
  });

  return app;
};

type RouteContext = Parameters<MiddlewareHandler<ApiBindings>>[0];
type PrivacyRequestRow = typeof privacyRequests.$inferSelect;
type SubjectPrivacyStateRow = typeof subjectPrivacyStates.$inferSelect;

const readRequestBody = async (c: RouteContext): Promise<unknown> => {
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return c.req.json();
  }

  if (contentType.includes("application/x-www-form-urlencoded") || contentType.includes("multipart/form-data")) {
    return c.req.parseBody();
  }

  return {};
};

const getSubjectPrivacyState = async (db: DbClient, twitchUserId: string): Promise<SubjectPrivacyStateRow | null> => {
  const [state] = await db
    .select()
    .from(subjectPrivacyStates)
    .where(eq(subjectPrivacyStates.twitchUserId, twitchUserId))
    .limit(1);

  return state ?? null;
};

const serializeSubjectPrivacyState = (state: SubjectPrivacyStateRow | null) => {
  return {
    publicProfileHidden: state?.publicProfileHidden ?? false,
    trackingOptedOut: state?.trackingOptedOut ?? false,
    rawDataRedactedAt: toIso(state?.rawDataRedactedAt),
    dataDeletedAt: toIso(state?.dataDeletedAt),
    latestRequestId: state?.latestRequestId ?? null
  };
};

const serializePrivacyRequest = (request: PrivacyRequestRow) => {
  return {
    id: request.id,
    requestType: request.requestType,
    status: request.status,
    subjectTwitchUserId: request.subjectTwitchUserId,
    requestedAt: request.requestedAt.toISOString(),
    resolvedAt: toIso(request.resolvedAt),
    latestError: request.latestError,
    details: request.details
  };
};

const isSubjectSuppressed = (state: { publicProfileHidden: boolean | null; trackingOptedOut: boolean | null }) => {
  return state.publicProfileHidden === true || state.trackingOptedOut === true;
};

const completePrivacyRequest = async (
  db: DbClient,
  requestId: string,
  actorAppUserId: string | null
): Promise<PrivacyRequestRow | null> => {
  return db.transaction(async (tx) => {
    const db = tx as unknown as DbClient;
    const [request] = await db.select().from(privacyRequests).where(eq(privacyRequests.id, requestId)).limit(1).for("update");
    if (request == null) {
      return null;
    }

    if (request.status === "completed") {
      return request;
    }

    const now = new Date();
    await invalidateCommunityMaps(db);
    await applyPrivacyRequestEffects(db, request, now);

    const [updated] = await db
      .update(privacyRequests)
      .set({
        status: "completed",
        reviewedByAppUserId: actorAppUserId,
        resolvedAt: now,
        latestError: null,
        updatedAt: now
      })
      .where(eq(privacyRequests.id, request.id))
      .returning();

    await db.insert(privacyRequestEvents).values({
      privacyRequestId: request.id,
      eventType: "completed",
      actorAppUserId,
      details: {},
      occurredAt: now
    });

    return updated ?? request;
  });
};

const applyPrivacyRequestEffects = async (db: DbClient, request: PrivacyRequestRow, now: Date) => {
  if (request.requestType === "public_profile_opt_out") {
    await upsertSubjectPrivacyState(db, request.subjectTwitchUserId, {
      publicProfileHidden: true,
      latestRequestId: request.id,
      updatedAt: now
    });
    return;
  }

  if (request.requestType === "tracking_opt_out") {
    await upsertSubjectPrivacyState(db, request.subjectTwitchUserId, {
      publicProfileHidden: true,
      trackingOptedOut: true,
      latestRequestId: request.id,
      updatedAt: now
    });
    await createChatAssignmentControl(db).closeForTrackingOptOut(request.subjectTwitchUserId, now);
    return;
  }

  await redactSubjectData(db, request.subjectTwitchUserId);
  await upsertSubjectPrivacyState(db, request.subjectTwitchUserId, {
    publicProfileHidden: true,
    trackingOptedOut: true,
    rawDataRedactedAt: now,
    dataDeletedAt: now,
    latestRequestId: request.id,
    updatedAt: now
  });
  await createChatAssignmentControl(db).closeForTrackingOptOut(request.subjectTwitchUserId, now);
};

const upsertSubjectPrivacyState = async (
  db: DbClient,
  twitchUserId: string,
  set: Partial<typeof subjectPrivacyStates.$inferInsert>
) => {
  await db
    .insert(subjectPrivacyStates)
    .values({
      twitchUserId,
      publicProfileHidden: set.publicProfileHidden ?? false,
      trackingOptedOut: set.trackingOptedOut ?? false,
      rawDataRedactedAt: set.rawDataRedactedAt,
      dataDeletedAt: set.dataDeletedAt,
      latestRequestId: set.latestRequestId,
      updatedAt: set.updatedAt
    })
    .onConflictDoUpdate({
      target: subjectPrivacyStates.twitchUserId,
      set
    });
};

const redactSubjectData = async (db: DbClient, twitchUserId: string) => {
  const [subject] = await db
    .select({ login: twitchUsers.login })
    .from(twitchUsers)
    .where(eq(twitchUsers.twitchUserId, twitchUserId))
    .limit(1);
  const subjectLogin = subject?.login ?? "";
  // The privacy transaction already holds the community state lock, excluding transfers.
  await db.execute(sql`select redact_archived_chat(encode_external_key(${twitchUserId}), ${subjectLogin})`);
  await db.execute(sql`select redact_archived_membership(${subjectLogin})`);

  await db.execute(sql`
    with linked_raw_irc as (
      select raw_irc_message_id as id
      from chat_messages
      where raw_irc_message_id is not null
        and (chatter_user_id = encode_external_key(${twitchUserId}) or (${subjectLogin} <> '' and chatter_login = ${subjectLogin}))
      union
      select raw_irc_message_id as id
      from chat_membership_events
      where raw_irc_message_id is not null
        and (chatter_user_id = ${twitchUserId} or (${subjectLogin} <> '' and chatter_login = ${subjectLogin}))
      union
      select raw_irc_message_id from membership_raw_evidence
      where chatter_user_id=${twitchUserId} or (${subjectLogin}<>'' and chatter_login=${subjectLogin})
    ),
    linked_raw_eventsub as (
      select raw_eventsub_event_id as id
      from chat_messages
      where raw_eventsub_event_id is not null
        and (chatter_user_id = encode_external_key(${twitchUserId}) or (${subjectLogin} <> '' and chatter_login = ${subjectLogin}))
      union
      select raw_eventsub_event_id as id
      from channel_events
      where raw_eventsub_event_id is not null
        and actor_user_id = ${twitchUserId}
    ),
    redacted_irc as (
      update raw_irc_records
      set raw_line = '[redacted by subject data deletion]',
          tags = encode_compact_json('{}'::jsonb),
          parse_error = null,
          updated_at = now()
      where id in (select id from linked_raw_irc)
      returning 1
    ),
    redacted_eventsub as (
      update raw_eventsub_events
      set payload = jsonb_build_object('redacted', true, 'reason', 'subject_data_deletion', 'event_type', event_type),
          updated_at = now()
      where id in (select id from linked_raw_eventsub)
      returning 1
    ),
    redacted_messages as (
      update chat_message_records
      set chatter_user_id = null,
          chatter_login = null,
          raw_text = null,
          badges = encode_compact_json('{}'::jsonb),
          emotes = encode_compact_json('{}'::jsonb),
          updated_at = now()
      where chatter_user_id = encode_external_key(${twitchUserId})
        or (${subjectLogin} <> '' and chatter_login = ${subjectLogin})
      returning 1
    ),
    redacted_membership as (
      update chat_membership_events
      set chatter_user_id = null,
          chatter_login = null,
          updated_at = now()
      where chatter_user_id = ${twitchUserId}
        or (${subjectLogin} <> '' and chatter_login = ${subjectLogin})
      returning 1
    ),
    redacted_presence as (
      update chat_presence_observations
      set chatter_user_id = null,
          chatter_login = null,
          chatter_display_name = null,
          updated_at = now()
      where chatter_user_id = ${twitchUserId}
        or (${subjectLogin} <> '' and chatter_login = ${subjectLogin})
      returning 1
    ),
    redacted_channel_events as (
      update channel_events
      set actor_user_id = null,
          updated_at = now()
      where actor_user_id = ${twitchUserId}
      returning 1
    ),
    redacted_raids as (
      update raids
      set source_broadcaster_user_id = case when source_broadcaster_user_id = ${twitchUserId} then null else source_broadcaster_user_id end,
          target_broadcaster_user_id = case when target_broadcaster_user_id = ${twitchUserId} then null else target_broadcaster_user_id end,
          updated_at = now()
      where source_broadcaster_user_id = ${twitchUserId}
         or target_broadcaster_user_id = ${twitchUserId}
      returning 1
    ),
    deleted_chatter_daily_stats as (
      delete from chatter_daily_stats
      where chatter_user_id = ${twitchUserId}
      returning 1
    ),
    deleted_membership_summaries as (
      delete from membership_daily_summaries
      where chatter_user_id=${twitchUserId} or (${subjectLogin}<>'' and chatter_login=${subjectLogin})
      returning 1
    ),
    deleted_membership_evidence as (
      delete from membership_raw_evidence
      where chatter_user_id=${twitchUserId} or (${subjectLogin}<>'' and chatter_login=${subjectLogin})
      returning 1
    ),
    revoked_sessions as (
      update sessions
      set revoked_at = coalesce(revoked_at, now()),
          updated_at = now()
      where app_user_id in (select id from app_users where twitch_user_id = ${twitchUserId})
      returning 1
    ),
    redacted_oauth as (
      update oauth_accounts
      set encrypted_access_token = null,
          encrypted_refresh_token = null,
          refresh_status = 'deleted_by_subject_request',
          latest_error = null,
          updated_at = now()
      where app_user_id in (select id from app_users where twitch_user_id = ${twitchUserId})
      returning 1
    )
    update twitch_users
    set description = null,
        profile_image_url = null,
        offline_image_url = null,
        updated_at = now()
    where twitch_user_id = ${twitchUserId}
  `);
  await db.execute(sql`select prune_membership_subject(${twitchUserId},${subjectLogin})`);
};

const requireInternal: MiddlewareHandler<ApiBindings> = async (c, next) => {
  if (!(await hasPrivilegedAccess(c))) {
    return c.json({ error: { code: "forbidden", message: "Internal endpoint is not public." } }, 403);
  }

  await next();
};

const requireAdmin: MiddlewareHandler<ApiBindings> = async (c, next) => {
  if (!(await hasAdminAccess(c))) {
    return c.json({ error: { code: "forbidden", message: "Admin login is required." } }, 403);
  }

  await next();
};

const isInternalAllowed = (config: AppConfig) => {
  return config.APP_MODE === "local" || config.APP_MODE === "private_mvp";
};

const hasAdminAccess = async (c: Parameters<MiddlewareHandler<ApiBindings>>[0]): Promise<boolean> => {
  return (await getCurrentSession(c))?.user.isAdmin === true;
};

const hasPrivilegedAccess = async (c: Parameters<MiddlewareHandler<ApiBindings>>[0]): Promise<boolean> => {
  if (isInternalAllowed(c.get("config"))) {
    return true;
  }

  const session = await getCurrentSession(c);
  return session?.user.isAdmin === true;
};

type CurrentSession = {
  sessionIdHash: string;
  user: {
    appUserId: string;
    twitchUserId: string;
    login: string | null;
    displayName: string | null;
    profileImageUrl: string | null;
    isAdmin: boolean;
  };
};

const getCurrentSession = async (c: Parameters<MiddlewareHandler<ApiBindings>>[0]): Promise<CurrentSession | null> => {
  const sessionToken = getCookie(c, sessionCookieName);
  if (sessionToken == null || sessionToken === "") {
    return null;
  }

  const apiConfig = c.get("config");
  const db = c.get("db");
  const sessionIdHash = hashSessionToken(sessionToken, apiConfig.SESSION_SECRET);
  const [row] = await db
    .select({
      sessionIdHash: sessions.sessionIdHash,
      lastSeenAt: sessions.lastSeenAt,
      appUserId: appUsers.id,
      twitchUserId: twitchUsers.twitchUserId,
      login: twitchUsers.login,
      displayName: twitchUsers.displayName,
      profileImageUrl: twitchUsers.profileImageUrl,
      isAdmin: appUsers.isAdmin,
      adminUserId: adminUsers.twitchUserId,
      oauthAccountId: oauthAccounts.id,
      encryptedAccessToken: oauthAccounts.encryptedAccessToken,
      encryptedRefreshToken: oauthAccounts.encryptedRefreshToken,
      tokenExpiresAt: oauthAccounts.expiresAt,
      tokenLastValidatedAt: oauthAccounts.lastValidatedAt
    })
    .from(sessions)
    .innerJoin(appUsers, eq(sessions.appUserId, appUsers.id))
    .innerJoin(twitchUsers, eq(appUsers.twitchUserId, twitchUsers.twitchUserId))
    .leftJoin(adminUsers, eq(appUsers.twitchUserId, adminUsers.twitchUserId))
    .leftJoin(oauthAccounts, and(eq(oauthAccounts.appUserId, appUsers.id), eq(oauthAccounts.provider, "twitch")))
    .where(and(eq(sessions.sessionIdHash, sessionIdHash), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date())))
    .limit(1);

  if (row == null) {
    return null;
  }

  const twitchSessionIsValid = await ensureTwitchSessionToken(db, apiConfig, {
    oauthAccountId: row.oauthAccountId,
    encryptedAccessToken: row.encryptedAccessToken,
    encryptedRefreshToken: row.encryptedRefreshToken,
    expiresAt: row.tokenExpiresAt,
    lastValidatedAt: row.tokenLastValidatedAt,
    twitchUserId: row.twitchUserId
  });
  if (!twitchSessionIsValid) {
    const now = new Date();
    await db
      .update(sessions)
      .set({ revokedAt: now, updatedAt: now })
      .where(eq(sessions.sessionIdHash, sessionIdHash));
    clearCookie(c, sessionCookieName, apiConfig);
    return null;
  }

  const now = new Date();
  const lastSeenThreshold = new Date(now.getTime() - sessionLastSeenUpdateIntervalMs);
  if (row.lastSeenAt < lastSeenThreshold) {
    await db
      .update(sessions)
      .set({ lastSeenAt: now, updatedAt: now })
      .where(and(eq(sessions.sessionIdHash, sessionIdHash), lt(sessions.lastSeenAt, lastSeenThreshold)));
  }

  return {
    sessionIdHash,
    user: {
      appUserId: row.appUserId,
      twitchUserId: row.twitchUserId,
      login: row.login,
      displayName: row.displayName,
      profileImageUrl: row.profileImageUrl,
      isAdmin: row.isAdmin || row.adminUserId != null || parseDelimitedList(apiConfig.ADMIN_TWITCH_USER_IDS).includes(row.twitchUserId)
    }
  };
};

const ensureTwitchSessionToken = async (
  db: DbClient,
  config: AppConfig,
  token: {
    oauthAccountId: string | null;
    encryptedAccessToken: string | null;
    encryptedRefreshToken: string | null;
    expiresAt: Date | null;
    lastValidatedAt: Date | null;
    twitchUserId: string;
  }
): Promise<boolean> => {
  if (token.oauthAccountId == null || token.encryptedAccessToken == null) {
    return false;
  }

  const now = new Date();
  const validationIsFresh = token.lastValidatedAt != null
    && now.getTime() - token.lastValidatedAt.getTime() < twitchTokenValidationIntervalMs;
  const tokenIsCurrent = token.expiresAt == null || token.expiresAt > now;
  if (validationIsFresh && tokenIsCurrent) {
    return true;
  }

  try {
    let accessToken = decryptSecret(token.encryptedAccessToken, config.SESSION_SECRET);
    let encryptedAccessToken = token.encryptedAccessToken;
    let encryptedRefreshToken = token.encryptedRefreshToken;
    let refreshStatus = "valid";

    if (!tokenIsCurrent) {
      if (
        encryptedRefreshToken == null ||
        config.TWITCH_CLIENT_ID === "" ||
        config.TWITCH_CLIENT_SECRET === ""
      ) {
        throw new Error("Twitch login token cannot be refreshed.");
      }

      const refreshed = await refreshTwitchUserAccessToken({
        clientId: config.TWITCH_CLIENT_ID,
        clientSecret: config.TWITCH_CLIENT_SECRET,
        refreshToken: decryptSecret(encryptedRefreshToken, config.SESSION_SECRET)
      });
      accessToken = refreshed.accessToken;
      encryptedAccessToken = encryptSecret(refreshed.accessToken, config.SESSION_SECRET);
      encryptedRefreshToken = refreshed.refreshToken == null
        ? encryptedRefreshToken
        : encryptSecret(refreshed.refreshToken, config.SESSION_SECRET);
      refreshStatus = "refreshed";
    }

    const validation = await validateTwitchAccessToken(accessToken);
    if (validation.clientId !== config.TWITCH_CLIENT_ID || validation.userId !== token.twitchUserId) {
      throw new Error("Twitch login token identity changed.");
    }

    await db
      .update(oauthAccounts)
      .set({
        scopes: validation.scopes,
        encryptedAccessToken,
        encryptedRefreshToken,
        expiresAt: new Date(now.getTime() + validation.expiresInSeconds * 1000),
        lastValidatedAt: now,
        refreshStatus,
        latestError: null,
        updatedAt: now
      })
      .where(eq(oauthAccounts.id, token.oauthAccountId));
    return true;
  } catch {
    await db
      .update(oauthAccounts)
      .set({
        refreshStatus: "validation_failed",
        latestError: "Twitch login validation failed.",
        updatedAt: now
      })
      .where(eq(oauthAccounts.id, token.oauthAccountId));
    return false;
  }
};

type ConfiguredTwitchLogin = AppConfig & {
  TWITCH_CLIENT_ID: string;
  TWITCH_CLIENT_SECRET: string;
  TWITCH_OAUTH_REDIRECT_URI: string;
};

const isTwitchLoginConfigured = (config: AppConfig): config is ConfiguredTwitchLogin => {
  return config.TWITCH_CLIENT_ID !== ""
    && config.TWITCH_CLIENT_SECRET !== ""
    && config.TWITCH_OAUTH_REDIRECT_URI != null
    && config.TWITCH_OAUTH_REDIRECT_URI !== "";
};

const persistConfiguredAdminGrant = async (
  db: DbClient,
  config: AppConfig,
  user: { twitchUserId: string; login: string },
  now: Date
) => {
  const normalizedLogin = user.login.toLowerCase();
  const configuredLogin = parseDelimitedList(config.ADMIN_TWITCH_LOGINS)
    .map((login) => login.toLowerCase())
    .find((login) => login === normalizedLogin);
  if (configuredLogin == null) {
    return;
  }

  const grantSource = `configured-login:${configuredLogin}`;
  const [existingGrant] = await db
    .select({ twitchUserId: adminUsers.twitchUserId })
    .from(adminUsers)
    .where(eq(adminUsers.grantedBy, grantSource))
    .limit(1);
  if (existingGrant != null && existingGrant.twitchUserId !== user.twitchUserId) {
    return;
  }

  await db
    .insert(adminUsers)
    .values({
      twitchUserId: user.twitchUserId,
      grantedBy: grantSource,
      grantedAt: now,
      updatedAt: now
    })
    .onConflictDoNothing({ target: adminUsers.twitchUserId });
};

const redirectToOwnData = (c: RouteContext, authStatus: string) => {
  const url = new URL("/me", c.get("config").PUBLIC_WEB_URL);
  url.searchParams.set("auth", authStatus);
  return c.redirect(url.toString());
};

const parseDelimitedList = (value: string): string[] => {
  return value
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
};

const escapeLikePattern = (value: string): string => {
  return value.replace(/[\\%_]/g, "\\$&");
};

const toIso = (value: Date | null | undefined): string | null => {
  return value == null ? null : value.toISOString();
};

const clearCookie = (c: Parameters<MiddlewareHandler<ApiBindings>>[0], name: string, config: AppConfig) => {
  setCookie(c, name, "", {
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: "Lax",
    path: "/",
    maxAge: 0
  });
};

const isChallengePayload = (payload: unknown): payload is { challenge: string } => {
  return typeof payload === "object" && payload != null && "challenge" in payload && typeof (payload as { challenge: unknown }).challenge === "string";
};

const extractSubscriptionId = (payload: unknown): string | null => {
  if (typeof payload !== "object" || payload == null || !("subscription" in payload)) {
    return null;
  }

  const subscription = (payload as { subscription?: unknown }).subscription;
  if (typeof subscription !== "object" || subscription == null || !("id" in subscription)) {
    return null;
  }

  const id = (subscription as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
};

const extractEventId = (payload: unknown): string | null => {
  if (typeof payload !== "object" || payload == null || !("event" in payload)) {
    return null;
  }

  const event = (payload as { event?: unknown }).event;
  if (typeof event !== "object" || event == null || !("id" in event)) {
    return null;
  }

  const id = (event as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
};
