import { sql } from "drizzle-orm";
import type { CommunityBuildClaim, DbClient } from "@twitch-tracker/db";
import { communityMapThresholds, type CommunityCoverage } from "@twitch-tracker/shared";
import { maxCommunityMemberships } from "./community-graph.js";
import { readCommunityPresence, readUnidentifiedLogins, type LoginEvidence } from "./community-presence.js";

export async function readCommunityInput(db: DbClient, claim: CommunityBuildClaim) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '180s'`);
    await tx.execute(sql`set local work_mem = '32MB'`);
    const unidentified = await readUnidentifiedLogins(tx, claim);
    const result = await tx.execute<{
      members: Array<{ chatterId: string; channelId: string; first: string; last: string }>;
      messages: number; missingSession: number; unknownSource: number; relayedMessages: number; evidence: LoginEvidence[];
    }>(sql`
      with observed as (
        select m.chatter_user_id, m.broadcaster_user_id, m.twitch_stream_id, m.received_at,
          case when lower(m.chatter_login) = any(${sql.param(unidentified)}::text[]) then lower(m.chatter_login) end as evidence_login,
          m.shared_chat_source_channel_id is not null and m.shared_chat_source_channel_id <> m.broadcaster_user_id as relayed,
          -- Look up the raw line only when the message has no stored answer. A join would
          -- read every raw record, although current messages always store it.
          m.shared_chat_source_channel_id is not null or coalesce(m.unrelayed_source, (
            select coalesce(r.unrelayed_source, r.raw_line like '@%' and split_part(r.raw_line, ' ', 1) !~ '(?:^@|;)source-room-id=[^;]+')
            from raw_irc_messages r where r.id = m.raw_irc_message_id
          )) as known_source
        from chat_history m
        where m.received_at >= ${claim.windowStart} and m.received_at < ${claim.windowEnd}
      ), by_stream as materialized (
        -- Session details are constant per stream, so match sessions to these groups
        -- instead of encoding a channel ID for every message.
        select chatter_user_id, broadcaster_user_id, twitch_stream_id, relayed, coalesce(known_source, false) as known_source,
          evidence_login, case when evidence_login is not null then (received_at at time zone 'UTC')::date end as evidence_day,
          min(received_at) as first, max(received_at) as last, count(*) as messages
        from observed group by 1, 2, 3, 4, 5, 6, 7
      ), grouped as materialized (
        -- Privacy is constant per person/channel in this repeatable-read snapshot.
        -- Apply it after grouping, avoiding per-message correlated predicates and
        -- materialization of millions of joined message rows.
        select m.chatter_user_id, m.broadcaster_user_id,
          min(m.first) filter (where s.is_finnish_eligible and known_source and not relayed) as first,
          max(m.last) filter (where s.is_finnish_eligible and known_source and not relayed) as last,
          coalesce(sum(m.messages) filter (where s.is_finnish_eligible and known_source and not relayed), 0) as qualifying,
          sum(m.messages) as messages,
          sum(m.messages) filter (where m.twitch_stream_id is null) as missing_session,
          sum(m.messages) filter (where s.is_finnish_eligible and not known_source) as unknown_source,
          sum(m.messages) filter (where s.is_finnish_eligible and relayed) as relayed_messages
        from by_stream m
        left join stream_sessions s on s.storage_key = m.twitch_stream_id and encode_external_key(s.broadcaster_user_id) = m.broadcaster_user_id
        group by m.chatter_user_id, m.broadcaster_user_id
      ), classified as materialized (
        select g.*,
          not exists (select 1 from subject_privacy_states p
            where encode_external_key(p.twitch_user_id) = g.chatter_user_id
              and (p.public_profile_hidden or p.tracking_opted_out or p.data_deleted_at is not null))
          and not exists (select 1 from subject_privacy_states p
            where encode_external_key(p.twitch_user_id) = g.broadcaster_user_id
              and (p.public_profile_hidden or p.tracking_opted_out or p.data_deleted_at is not null))
          and not exists (select 1 from bot_accounts b where encode_external_key(b.twitch_user_id) = g.chatter_user_id) as permitted
        from grouped g
      ), members as (
        select decode_external_key(chatter_user_id) as "chatterId",
          decode_external_key(broadcaster_user_id) as "channelId", first, last
        from classified where permitted and qualifying >= 3 and chatter_user_id is not null
        order by "chatterId", "channelId" limit ${maxCommunityMemberships + 1}
      )
      select coalesce((select jsonb_agg(m) from members m), '[]'::jsonb) as members,
        -- Different IDs on the same login/day must all be returned to remain ambiguous.
        coalesce((select jsonb_agg(e) from (
          select distinct evidence_login as login, evidence_day as day, decode_external_key(chatter_user_id) as id
          from by_stream where evidence_login is not null and chatter_user_id is not null
        ) e), '[]'::jsonb) as evidence,
        coalesce(sum(messages), 0)::int as messages,
        coalesce(sum(missing_session), 0)::int as "missingSession",
        coalesce(sum(unknown_source) filter (where permitted), 0)::int as "unknownSource",
        coalesce(sum(relayed_messages) filter (where permitted), 0)::int as "relayedMessages"
      from classified
    `);
    const { members, evidence, ...diagnostics } = result.rows[0]!;
    if (members.length > maxCommunityMemberships) throw new Error("Community membership budget exceeded");
    // The planner expects a handful of streams instead of over 100,000 and would
    // unpack the archived presence history again for each one.
    await tx.execute(sql`set local enable_nestloop = off`);
    const presence = await readCommunityPresence(tx, claim, evidence);
    const combined = new Map(members.map((row) => [`${row.chatterId}\0${row.channelId}`, { ...row, weight: 1 }]));
    for (const row of presence.members) {
      const key = `${row.chatterId}\0${row.channelId}`;
      if (!combined.has(key)) {
        combined.set(key, { ...row, weight: 0.25 });
        presence.coverage.presenceOnlyMemberships++;
      }
    }
    if (combined.size > maxCommunityMemberships) throw new Error("Community membership budget exceeded");
    let first: Date | null = null, last: Date | null = null;
    for (const row of combined.values()) {
      const rowFirst = new Date(row.first), rowLast = new Date(row.last);
      if (first == null || rowFirst < first) first = rowFirst;
      if (last == null || rowLast > last) last = rowLast;
    }
    const coverage: CommunityCoverage = { ...diagnostics, thresholds: communityMapThresholds, qualifyingMemberships: combined.size, presence: presence.coverage,
      firstObservedAt: first?.toISOString() ?? null, lastObservedAt: last?.toISOString() ?? null };
    return { memberships: [...combined.values()].map(({ chatterId, channelId, weight }) => ({ chatterId, channelId, weight })), coverage };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
