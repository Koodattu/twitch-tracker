import { sql } from "drizzle-orm";
import type { CommunityBuildClaim, DbClient } from "@twitch-tracker/db";
import type { CommunityCoverage } from "@twitch-tracker/shared";
import { maxCommunityMemberships } from "./community-graph.js";

/** A person seen using a login on a UTC day. */
export type LoginEvidence = { login: string; day: string; id: string };

/** Logins in the presence history without a recorded person. Chat evidence is only needed for these. */
export async function readUnidentifiedLogins(db: Pick<DbClient, "execute">, claim: CommunityBuildClaim) {
  const { rows } = await db.execute<{ login: string }>(sql`
    select lower(chatter_login) as login from membership_event_identities
    where chatter_user_id is null and chatter_login is not null
    union
    select lower(chatter_login) from membership_daily_history
    where day >= (${claim.windowStart}::timestamptz at time zone 'UTC')::date
      and day < (${claim.windowEnd}::timestamptz at time zone 'UTC')::date
      and chatter_user_id is null and chatter_login is not null
  `);
  return rows.map(({ login }) => login);
}

export async function readCommunityPresence(db: Pick<DbClient, "execute">, claim: CommunityBuildClaim, chatEvidence: LoginEvidence[]) {
  const result = await db.execute<{
    members: Array<{ chatterId: string; channelId: string; first: string; last: string }>;
    events: number; unresolvedEvents: number; recoveredEvents: number; observedChannels: number; snapshotChannels: number;
  }>(sql`
    with observed as materialized (
      -- Keep the login only where the person is unknown.
      select identity.chatter_user_id as person, case when identity.chatter_user_id is null then lower(identity.chatter_login) end as login,
        c.broadcaster_user_id as channel, m.received_at as first, m.received_at as last,
        (m.received_at at time zone 'UTC')::date as day, 1::bigint as event_count, false as snapshot
      from membership_events m
      join membership_event_contexts c on c.id = m.context_id
      join membership_event_identities identity on identity.id = m.identity_id
      join stream_sessions s on s.twitch_stream_id = c.twitch_stream_id and s.broadcaster_user_id = c.broadcaster_user_id
      where m.received_at >= ${claim.windowStart} and m.received_at < ${claim.windowEnd}
        and s.is_finnish_eligible and m.received_at >= s.started_at
        and (s.ended_at is null or m.received_at <= s.ended_at)
        -- The view reconstructs the default source with coalesce, hiding its
        -- statistics. NULL is exactly irc_membership; non-defaults start with !.
        and m.source_override is null
      union all
      select d.chatter_user_id, case when d.chatter_user_id is null then lower(d.chatter_login) end,
        c.broadcaster_user_id, d.community_first_at, d.community_last_at, d.day, d.community_event_count::bigint, false
      from membership_daily_history d join membership_event_contexts c on c.id=d.context_id
      join stream_sessions s on s.twitch_stream_id=c.twitch_stream_id and s.broadcaster_user_id=c.broadcaster_user_id
      where d.day >= (${claim.windowStart}::timestamptz at time zone 'UTC')::date
        and d.day < (${claim.windowEnd}::timestamptz at time zone 'UTC')::date
        and d.community_event_count>0 and s.is_finnish_eligible
      union all
      select p.chatter_user_id, null, p.broadcaster_user_id, p.observed_at, p.observed_at,
        (p.observed_at at time zone 'UTC')::date, 1::bigint, true
      from chat_presence_observations p
      join chat_presence_snapshots snap on snap.id = p.snapshot_id
        and snap.broadcaster_user_id = p.broadcaster_user_id and snap.twitch_stream_id = p.twitch_stream_id
      join stream_sessions s on s.twitch_stream_id = p.twitch_stream_id and s.broadcaster_user_id = p.broadcaster_user_id
      where p.observed_at >= ${claim.windowStart} and p.observed_at < ${claim.windowEnd}
        and s.is_finnish_eligible and p.observed_at >= s.started_at
        and (s.ended_at is null or p.observed_at <= s.ended_at)
        and snap.request_status in ('succeeded', 'truncated') and p.source = 'helix.get_chatters'
    ), evidence as (
      select login, day, id from jsonb_to_recordset(${JSON.stringify(chatEvidence)}::jsonb) as chat(login text, day date, id text)
      union
      select lower(chatter_login), (observed_at at time zone 'UTC')::date, chatter_user_id
      from chat_presence_observations where observed_at >= ${claim.windowStart} and observed_at < ${claim.windowEnd}
        and chatter_login is not null and chatter_user_id is not null
    ), identities as materialized (
      select login, day, min(id) as id from evidence group by login, day having count(*) = 1
    ), events as not materialized (
      select coalesce(o.person, i.id) as person, o.channel, o.first, o.last, o.day, o.event_count, i.id is not null as recovered, o.snapshot
      from observed o left join identities i on i.login = o.login and i.day = o.day
    ), pairs as (
      select person, channel, min(first) as first, max(last) as last, count(distinct day) as days
      from events where person is not null group by person, channel
    ), permitted as materialized (
      select * from pairs e
      where not exists (select 1 from subject_privacy_states p where p.twitch_user_id = e.person
          and (p.public_profile_hidden or p.tracking_opted_out or p.data_deleted_at is not null))
        and not exists (select 1 from subject_privacy_states p where p.twitch_user_id = e.channel
          and (p.public_profile_hidden or p.tracking_opted_out or p.data_deleted_at is not null))
        and not exists (select 1 from bot_accounts b where b.twitch_user_id = e.person)
    ), qualified as (
      select person as "chatterId", channel as "channelId", first, last from permitted
      where days >= 2 and last - first >= interval '6 hours'
        and person not in (select person from permitted group by person having count(*) > 50)
      order by person, channel limit ${maxCommunityMemberships + 1}
    ), channel_totals as (
      select channel, sum(event_count) as events, sum(event_count) filter (where person is null) as unresolved,
        sum(event_count) filter (where recovered) as recovered, bool_or(snapshot) as snapshot
      from events group by channel
    )
    select coalesce((select jsonb_agg(q) from qualified q), '[]'::jsonb) as members,
      coalesce(sum(events),0)::int as events, coalesce(sum(unresolved),0)::int as "unresolvedEvents",
      coalesce(sum(recovered),0)::int as "recoveredEvents",
      count(*)::int as "observedChannels",
      count(*) filter (where snapshot)::int as "snapshotChannels" from channel_totals
  `);
  const { members, ...diagnostics } = result.rows[0]!;
  if (members.length > maxCommunityMemberships) throw new Error("Community membership budget exceeded");
  const coverage: NonNullable<CommunityCoverage["presence"]> = {
    ...diagnostics, qualifyingMemberships: members.length, presenceOnlyMemberships: 0
  };
  return { members, coverage };
}
