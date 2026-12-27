import { communityMapSnapshots, communityMapState, subjectPrivacyStates, twitchUsers, type DbClient } from "@twitch-tracker/db";
import {
  addDays, channelSlotDays, finnishDay, finnishDayStart, insightDays,
  type CategoryInsights, type CategoryRef, type ChannelInsights, type ChannelRef, type InsightPeriod, type RankedChannel, type RelatedChannel, type SceneInsights
} from "@twitch-tracker/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createDailyCache } from "./daily-cache.js";
import { createCalendar, median, rankChannels, risingChannels, summarizeHours, summarizeOwnWeek, type ChannelFigures, type InsightCalendar, type StreamHour } from "./insight-summary.js";

const listLength = 10;
const categoryLimit = 60;
// Read spare entries, because hidden channels and bots are removed afterwards.
const spareLength = 25;
// Accounts present in this many channels at once are bots, not viewers.
const presenceChannelLimit = 50;
const presenceDelayDays = 7;
const chatBots = new Set(["streamelements", "soundalerts", "streamlabs", "botrixoficial", "blerp", "own3d", "streamstickers", "commanderroot", "pokemoncommunitygame"]);
const isChatBot = (login: string) => chatBots.has(login) || /bot_?\d*$/i.test(login);

type Scene = {
  fromDay: string; toDay: string; calendar: InsightCalendar; rows: StreamHour[]; rowsByCategory: Map<string, StreamHour[]>;
  categoryNames: Map<string, string>; channels: ChannelFigures[]; ranks: Map<string, number>; summary: ReturnType<typeof summarizeHours>;
};
type ChatterFigure = { id: string; value: number };
type ChannelChatters = { byMessages: ChatterFigure[]; byTime: ChatterFigure[] };

/** Reading weeks of history can take longer than a page request, but must still end. */
const readHistory = <T>(db: DbClient, read: (tx: Pick<DbClient, "execute">) => Promise<T>) => db.transaction(async (tx) => {
  await tx.execute(sql`set local statement_timeout = '120s'`);
  return read(tx);
}, { accessMode: "read only" });

async function loadScene(db: DbClient, today: string): Promise<Scene> {
  const fromDay = addDays(today, -insightDays), toDay = addDays(today, -1);
  const from = finnishDayStart(fromDay), to = finnishDayStart(today);
  const { hours, names } = await readHistory(db, async (tx) => ({
    hours: (await tx.execute<{ channel: string; category: string | null; hour: number; viewers: number; seconds: number }>(sql`
      with sessions as materialized (
        select storage_key, broadcaster_user_id, started_at, coalesce(ended_at, last_seen_live_at) as ended_at, latest_category_id
        from stream_sessions where started_at < ${to} and coalesce(ended_at, last_seen_live_at) > ${from}
          and (is_finnish_eligible or finnish_match_reason is not null)
      ), hours as (
        select twitch_stream_id, date_trunc('hour', bucket_start) as hour, avg(viewer_count_avg) as viewers
        from stream_activity_history
        where bucket_start >= ${from} and bucket_start < ${to} and viewer_count_avg is not null
        group by 1, 2
      ), categories as materialized (
        -- A title marks a full observation, so its category holds until the next one.
        select twitch_stream_id, category_id, observed_at, lead(observed_at) over changes as next_at, row_number() over changes as position
        from stream_snapshots where title is not null and observed_at >= ${from} and observed_at < ${to}
        window changes as (partition by twitch_stream_id order by observed_at, id)
      )
      select s.broadcaster_user_id as channel, coalesce(c.category_id, s.latest_category_id) as category,
        extract(epoch from h.hour)::int as hour, round(h.viewers)::int as viewers,
        round(extract(epoch from least(s.ended_at, h.hour + interval '1 hour') - greatest(s.started_at, h.hour)))::int as seconds
      from hours h join sessions s on s.storage_key = h.twitch_stream_id
      left join categories c on c.twitch_stream_id = h.twitch_stream_id
        and (c.position = 1 or c.observed_at <= h.hour + interval '30 minutes')
        and (c.next_at is null or c.next_at > h.hour + interval '30 minutes')
      where least(s.ended_at, h.hour + interval '1 hour') > greatest(s.started_at, h.hour)
    `)).rows,
    names: (await tx.execute<CategoryRef>(sql`
      select distinct on (id) id, name from (
        select latest_category_id as id, latest_category_name as name, last_seen_live_at as seen from stream_sessions
          where started_at < ${to} and coalesce(ended_at, last_seen_live_at) > ${from}
        union all
        select category_id, category_name, observed_at from stream_snapshots
          where title is not null and observed_at >= ${from} and observed_at < ${to}
      ) c where id <> '' and name <> '' order by id, seen desc
    `)).rows
  }));
  // The same few thousand identifiers repeat in every row, so share one copy of each.
  const shared = new Map<string, string>();
  const intern = (value: string) => {
    const known = shared.get(value);
    if (known != null) return known;
    shared.set(value, value);
    return value;
  };
  const rows = hours.map((row): StreamHour => ({
    channel: intern(row.channel), category: row.category == null || row.category === "" ? null : intern(row.category),
    hour: row.hour, viewers: row.viewers, live: row.seconds / 3600
  }));
  const rowsByCategory = new Map<string, StreamHour[]>();
  for (const row of rows) {
    if (row.category == null) continue;
    const list = rowsByCategory.get(row.category);
    if (list == null) rowsByCategory.set(row.category, [row]);
    else list.push(row);
  }
  const calendar = createCalendar(fromDay, toDay);
  const channels = rankChannels(rows, calendar);
  return {
    fromDay, toDay, calendar, rows, rowsByCategory, channels, ranks: new Map(channels.map(({ id }, index) => [id, index + 1])),
    categoryNames: new Map(names.map(({ id, name }) => [id, name])), summary: summarizeHours(rows, calendar, median)
  };
}

async function loadChatters(db: DbClient, today: string) {
  const from = addDays(today, -insightDays);
  const { messages, presence } = await readHistory(db, async (tx) => ({
    messages: (await tx.execute<{ channel: string; chatter: string; value: number }>(sql`
      select decode_external_key(channel) as channel, decode_external_key(chatter) as chatter, value from (
        select channel, chatter, value, row_number() over (partition by channel order by value desc, chatter) as position from (
          select broadcaster_user_id as channel, chatter_user_id as chatter, count(*)::int as value from chat_history
          where received_at >= ${finnishDayStart(from)} and received_at < ${finnishDayStart(today)}
            and chatter_user_id <> broadcaster_user_id
            and (shared_chat_source_channel_id is null or shared_chat_source_channel_id = broadcaster_user_id)
          group by 1, 2 having count(*) >= 5
        ) counts
      ) ranked where position <= ${spareLength}
    `)).rows,
    // Time in chat is summarized a week after a stream, so this window ends a week earlier.
    presence: (await tx.execute<{ channel: string; chatter: string; value: number }>(sql`
      with times as materialized (
        select c.broadcaster_user_id as channel, h.chatter_user_id as chatter,
          (sum(h.matched_milliseconds + h.estimated_milliseconds) / 1000)::int as value
        from membership_daily_history h join membership_event_contexts c on c.id = h.context_id
        where h.day >= ${addDays(from, -presenceDelayDays)}::date and h.day < ${addDays(today, -presenceDelayDays)}::date and h.chatter_user_id <> c.broadcaster_user_id
        group by 1, 2
      )
      select channel, chatter, value from (
        select *, row_number() over (partition by channel order by value desc, chatter) as position from times
        where value >= 3600 and chatter not in (select chatter from times group by chatter having count(*) > ${presenceChannelLimit})
      ) ranked where position <= ${spareLength}
    `)).rows
  }));
  const channels = new Map<string, ChannelChatters>();
  const add = (rows: typeof messages, key: keyof ChannelChatters) => {
    for (const { channel, chatter, value } of rows) {
      const lists = channels.get(channel) ?? { byMessages: [], byTime: [] };
      lists[key].push({ id: chatter, value });
      channels.set(channel, lists);
    }
  };
  add(messages, "byMessages");
  add(presence, "byTime");
  for (const lists of channels.values()) for (const list of [lists.byMessages, lists.byTime]) list.sort((a, b) => b.value - a.value);
  return channels;
}

/** Names are read on every request, so a hidden account disappears at once. */
async function readVisible(db: DbClient, ids: string[]) {
  if (ids.length === 0) return new Map<string, ChannelRef>();
  const rows = await db.select({ id: twitchUsers.twitchUserId, login: twitchUsers.login, displayName: twitchUsers.displayName, profileImageUrl: twitchUsers.profileImageUrl })
    .from(twitchUsers).leftJoin(subjectPrivacyStates, eq(subjectPrivacyStates.twitchUserId, twitchUsers.twitchUserId))
    .where(and(inArray(twitchUsers.twitchUserId, [...new Set(ids)]), sql`${twitchUsers.login} <> ''`,
      sql`not coalesce(${subjectPrivacyStates.publicProfileHidden}, false) and not coalesce(${subjectPrivacyStates.trackingOptedOut}, false) and ${subjectPrivacyStates.dataDeletedAt} is null`));
  return new Map(rows.map(({ id, login, ...user }) => [id, { ...user, login: login! }]));
}

export function createInsights(db: DbClient) {
  const getScene = createDailyCache("scene", (today) => loadScene(db, today));
  // Both read weeks of history, so run them one after the other.
  const getChatters = createDailyCache("chatters", async (today) => {
    await getScene(120_000);
    return loadChatters(db, today);
  });

  const categoryRef = (scene: Scene, id: string | null): CategoryRef | null => {
    const name = id == null ? undefined : scene.categoryNames.get(id);
    return id == null || name == null ? null : { id, name };
  };
  const nameChannels = (scene: Scene, channels: ChannelFigures[], users: Map<string, ChannelRef>) => channels.flatMap((channel) => {
    const user = users.get(channel.id);
    const ranked: RankedChannel | null = user == null ? null : { ...user, viewerCountAvg: channel.viewerCountAvg, liveHours: channel.liveHours,
      hoursWatched: channel.hoursWatched, category: categoryRef(scene, channel.category) };
    return ranked == null ? [] : [{ channel, ranked }];
  });

  return {

    async getSceneInsights(): Promise<SceneInsights | null> {
      // Have the slower chatter lists ready by the time someone opens a channel.
      void getChatters(0);
      const scene = await getScene();
      if (scene == null) return null;
      const top = scene.channels.slice(0, spareLength), rising = risingChannels(scene.channels).slice(0, spareLength);
      const users = await readVisible(db, [...top, ...rising].map(({ id }) => id));
      const periodHours = scene.calendar.days.reduce((sum, day) => sum + day.hours, 0);
      return {
        fromDay: scene.fromDay, toDay: scene.toDay, ...scene.summary,
        topChannels: nameChannels(scene, top, users).slice(0, listLength).map(({ ranked }) => ranked),
        risingChannels: nameChannels(scene, rising, users).slice(0, listLength).map(({ channel, ranked }) => ({
          ...ranked, viewerCountAvg: channel.recentViewerCountAvg!, previousViewerCountAvg: channel.previousViewerCountAvg! })),
        topCategories: [...scene.rowsByCategory].flatMap(([id, rows]) => {
          const category = categoryRef(scene, id);
          const watched = rows.reduce((sum, row) => sum + row.viewers * row.live, 0);
          return category == null ? [] : [{ ...category, viewers: Math.round(watched / periodHours), hoursWatched: Math.round(watched), channelCount: new Set(rows.map((row) => row.channel)).size }];
        }).sort((a, b) => b.hoursWatched - a.hoursWatched || a.id.localeCompare(b.id)).slice(0, categoryLimit)
      };
    },

    /** Returns null for a category no Finnish stream has used. */
    async getCategoryInsights(id: string): Promise<CategoryInsights | null> {
      const scene = await getScene();
      const name = scene?.categoryNames.get(id) ?? (await db.execute<{ name: string }>(sql`
        select latest_category_name as name from stream_sessions where latest_category_id = ${id} and latest_category_name <> '' order by started_at desc limit 1
      `)).rows[0]?.name;
      if (name == null) return null;
      const rows = scene?.rowsByCategory.get(id);
      if (scene == null || rows == null) return { id, name, insights: null };
      const top = rankChannels(rows, scene.calendar).slice(0, spareLength);
      const insights: InsightPeriod = {
        fromDay: scene.fromDay, toDay: scene.toDay, ...summarizeHours(rows, scene.calendar),
        topChannels: nameChannels(scene, top, await readVisible(db, top.map((channel) => channel.id))).slice(0, listLength).map(({ ranked }) => ranked)
      };
      return { id, name, insights };
    },

    async getChannelInsights(channelId: string): Promise<ChannelInsights> {
      const since = finnishDayStart(addDays(finnishDay(), 1 - channelSlotDays));
      const [scene, chatters, own, audience] = await Promise.all([
        getScene(), getChatters(),
        db.execute<{ hour: number; viewers: number }>(sql`
          select extract(epoch from date_trunc('hour', a.bucket_start))::int as hour, avg(a.viewer_count_avg)::int as viewers
          from stream_sessions s cross join lateral (
            select bucket_start, viewer_count_avg from stream_activity_history
            where twitch_stream_id = s.storage_key and bucket_start >= ${since} and viewer_count_avg is not null offset 0
          ) a
          where s.broadcaster_user_id = ${channelId} and coalesce(s.ended_at, s.last_seen_live_at) >= ${since}
          group by 1
        `),
        readAudience(db, channelId)
      ]);
      const { week, blocks, bestSlots } = summarizeOwnWeek(own.rows);
      const lists = chatters?.get(channelId);
      const users = await readVisible(db, [...lists?.byMessages ?? [], ...lists?.byTime ?? []].map(({ id }) => id));
      const nameChatters = (list: ChatterFigure[]) => list.flatMap(({ id, value }) => {
        const user = users.get(id);
        return user == null || isChatBot(user.login) ? [] : [{ ...user, value }];
      }).slice(0, listLength);

      const position = scene?.ranks.get(channelId);
      const main = scene == null || position == null ? null : categoryRef(scene, scene.channels[position - 1]!.category);
      const mainSlots = scene == null || main == null ? [] : summarizeHours(scene.rowsByCategory.get(main.id) ?? [], scene.calendar).bestSlots;
      const useMain = mainSlots.length > 0;
      const untried = (useMain ? mainSlots : scene?.summary.bestSlots ?? [])
        .filter((slot) => !blocks[slot.weekday * 24 + slot.hour]!.tried);
      return {
        rank: scene == null || position == null ? null : { position, channelCount: scene.channels.length },
        week, bestSlots, untriedSlots: { basis: useMain ? main : null, slots: untried.slice(0, 3) }, audience,
        chatters: lists == null ? null : { byMessages: nameChatters(lists.byMessages), byTime: nameChatters(lists.byTime) }
      };
    }
  };
}

/** Channels that share the most chat participants, from the current community map. */
async function readAudience(db: DbClient, channelId: string): Promise<RelatedChannel[]> {
  const { rows } = await db.execute<{ id: string; shared: number; participants: number; category: (CategoryRef & { share: number }) | null }>(sql`
    with graph as materialized (
      select s.graph from ${communityMapState} t join ${communityMapSnapshots} s on s.id = t.snapshot_id and s.privacy_version = t.privacy_version and s.valid
      where t.id = 'current'
    ), nodes as materialized (
      select n->>'id' as id, coalesce((n->>'participants')::int, (n->>'chatters')::int) as participants, n->'category' as category
      from graph, jsonb_array_elements(graph.graph->'nodes') n
    )
    select o.id, (e->>'shared')::int as shared, own.participants, o.category
    from graph cross join lateral jsonb_array_elements(graph.graph->'edges') e
    join nodes own on own.id = ${channelId}
    join nodes o on o.id = case when e->>'source' = ${channelId} then e->>'target' else e->>'source' end
    where ${channelId} in (e->>'source', e->>'target')
    order by shared desc, o.id limit ${spareLength}
  `);
  const users = await readVisible(db, rows.map((row) => row.id));
  return rows.flatMap((row) => {
    const user = users.get(row.id);
    return user == null ? [] : [{ ...user, shared: row.shared, share: row.participants === 0 ? 0 : row.shared / row.participants,
      category: row.category == null ? null : { id: row.category.id, name: row.category.name } }];
  }).slice(0, listLength);
}
