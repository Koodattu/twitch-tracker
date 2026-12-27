import { channels, subjectPrivacyStates, twitchUsers, type DbClient } from "@twitch-tracker/db";
import { recentObservationMinutes, type ChannelSuggestion } from "@twitch-tracker/shared";
import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";

const namesMaxAgeMs = 5 * 60_000;
const suggestionLimit = 8;

type ChannelName = { id: string; login: string; displayName: string };

type ChannelSearchRow = {
  twitchUserId: string; login: string; displayName: string | null; profileImageUrl: string | null;
  latestStreamId: string; latestTitle: string | null; latestCategoryId: string | null; latestCategoryName: string | null;
  startedAt: string; endedAt: string | null; lastSeenLiveAt: string;
};

/**
 * Channel names are matched in memory, because looking up thousands of names on
 * disk for each search takes seconds when they are not cached. The names may be
 * minutes old; privacy, eligibility and live state are always read fresh.
 */
export function createChannelSearch(db: DbClient) {
  let names: Promise<ChannelName[]> | null = null;
  let loadedAt = 0;

  const loadNames = () => {
    if (names != null && Date.now() - loadedAt < namesMaxAgeMs) return names;
    loadedAt = Date.now();
    names = db.select({ id: channels.twitchUserId, login: twitchUsers.login, displayName: twitchUsers.displayName })
      .from(channels).innerJoin(twitchUsers, eq(twitchUsers.twitchUserId, channels.twitchUserId))
      .where(and(eq(channels.hasBeenSeenFinnish, true), isNotNull(twitchUsers.login), ne(twitchUsers.login, "")))
      .orderBy(sql`${channels.lastSeenFinnishAt} desc nulls last`, twitchUsers.login)
      .then((rows) => rows.map((row) => ({ id: row.id, login: (row.login ?? "").toLowerCase(), displayName: (row.displayName ?? "").toLowerCase() })))
      .catch((error: unknown) => { names = null; throw error; });
    return names;
  };

  return {
    async suggest(query: string): Promise<ChannelSuggestion[]> {
      const needle = query.toLowerCase();
      const exact: string[] = [], starts: string[] = [], contains: string[] = [];
      for (const { id, login, displayName } of await loadNames()) {
        if (login === needle || displayName === needle) exact.push(id);
        else if (login.startsWith(needle) || displayName.startsWith(needle)) starts.push(id);
        else if (login.includes(needle) || displayName.includes(needle)) contains.push(id);
      }
      // Read twice the limit so hidden channels do not shorten the list.
      const ids = [...exact, ...starts, ...contains].slice(0, suggestionLimit * 2);
      if (ids.length === 0) return [];
      const sessions = sql`select 1 from stream_sessions s where s.broadcaster_user_id = twitch_users.twitch_user_id`;
      const rows = await db.select({
        id: twitchUsers.twitchUserId, login: sql<string>`${twitchUsers.login}`, displayName: twitchUsers.displayName,
        profileImageUrl: twitchUsers.profileImageUrl,
        isLive: sql<boolean>`exists (${sessions} and s.ended_at is null and s.last_seen_live_at >= ${new Date(Date.now() - recentObservationMinutes * 60_000)})`
      }).from(twitchUsers).leftJoin(subjectPrivacyStates, eq(subjectPrivacyStates.twitchUserId, twitchUsers.twitchUserId))
        .where(and(inArray(twitchUsers.twitchUserId, ids),
          sql`not coalesce(${subjectPrivacyStates.publicProfileHidden}, false) and not coalesce(${subjectPrivacyStates.trackingOptedOut}, false)`,
          sql`exists (${sessions} and (s.is_finnish_eligible or s.finnish_match_reason is not null))`));
      const byId = new Map(rows.map(({ id, ...row }) => [id, row]));
      return ids.flatMap((id) => byId.get(id) ?? []).slice(0, suggestionLimit);
    },

    /** Channels whose name, latest title or latest category matches, most recent stream first. */
    async search(input: { query: string; pattern: string; includeHidden: boolean; limit: number; offset: number }) {
      const needle = input.query.toLowerCase();
      const ids = (await loadNames()).filter(({ login, displayName }) => login.includes(needle) || displayName.includes(needle)).map(({ id }) => id);
      const matches = (...columns: string[]) => sql.join(columns.map((column) => sql`${sql.raw(column)} ilike ${input.pattern}`), sql` or `);
      const eligible = sql`(is_finnish_eligible or finnish_match_reason is not null)`;
      // Look up one latest stream per candidate instead of sorting every stream.
      const { rows } = await db.execute<ChannelSearchRow>(sql`
        with candidates as materialized (
          select id from unnest(${sql.param(ids)}::text[]) id
          union
          select broadcaster_user_id from stream_sessions where ${eligible} and (${matches("latest_title", "latest_category_name")})
        )
        select u.twitch_user_id as "twitchUserId", u.login, u.display_name as "displayName", u.profile_image_url as "profileImageUrl",
          l.twitch_stream_id as "latestStreamId", l.latest_title as "latestTitle", l.latest_category_id as "latestCategoryId", l.latest_category_name as "latestCategoryName",
          l.started_at as "startedAt", l.ended_at as "endedAt", l.last_seen_live_at as "lastSeenLiveAt"
        from candidates c
        cross join lateral (
          select * from stream_sessions where broadcaster_user_id = c.id and ${eligible}
          order by started_at desc, twitch_stream_id desc limit 1
        ) l
        cross join lateral (select * from twitch_users where twitch_user_id = c.id offset 0) u
        left join subject_privacy_states p on p.twitch_user_id = c.id
        where u.login <> '' and (${matches("u.login", "u.display_name", "l.latest_title", "l.latest_category_name")})
          and (${input.includeHidden} or not (coalesce(p.public_profile_hidden, false) or coalesce(p.tracking_opted_out, false)))
        order by l.started_at desc, u.login, u.twitch_user_id
        limit ${input.limit} offset ${input.offset}
      `);
      return rows.map((row) => ({ ...row, startedAt: new Date(row.startedAt), endedAt: row.endedAt == null ? null : new Date(row.endedAt), lastSeenLiveAt: new Date(row.lastSeenLiveAt) }));
    }
  };
}
