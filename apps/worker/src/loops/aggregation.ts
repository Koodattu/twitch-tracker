import { ingestionRuns } from "@twitch-tracker/db";
import { and, eq, sql } from "drizzle-orm";
import type { WorkerContext } from "../worker.js";
import { runWithIngestionRecord, startIntervalLoop } from "./common.js";
import { packScheduledHistory } from "./history.js";

const boundaryRepairJobType = "aggregation-boundary-repair-v1";
// Charts only need recent intervals between runs. The configured lookback also
// repairs late or missed records and recounts whole days, which reads far more
// chat, so it runs hourly and on startup.
const recentLookbackHours = 2;
const fullRollupIntervalMs = 60 * 60_000;

export const runAggregationLoop = (context: WorkerContext) => {
  let historyRepaired = false;
  let lastFullRollupAt = -Infinity;
  return startIntervalLoop({
    name: "aggregation",
    intervalMs: context.config.AGGREGATION_INTERVAL_MS,
    context,
    run: async () => {
      const bucketMinutes = Math.max(1, context.config.AGGREGATION_BUCKET_MINUTES);
      const lookbackHours = Math.max(1, context.config.AGGREGATION_LOOKBACK_HOURS);

      if (!historyRepaired) {
        await repairHistoricalBoundaries(context, bucketMinutes);
        historyRepaired = true;
      }
      const startedAt = Date.now();
      const full = startedAt - lastFullRollupAt >= fullRollupIntervalMs;
      const runLookbackHours = full ? lookbackHours : Math.min(lookbackHours, recentLookbackHours);
      await rollupBuckets(context, bucketMinutes, runLookbackHours);
      if (full) {
        await rollupDays(context, lookbackHours);
        lastFullRollupAt = startedAt;
      }

      return {
        bucketMinutes,
        lookbackHours: runLookbackHours,
        // Both timers start together. Activity must wait until our own bucket writes release their locks.
        archivedActivity: await packScheduledHistory(context, "activity"),
        rollupsExecuted: full ? 8 : 4
      };
    }
  });
};

type BucketContext = { db: Pick<WorkerContext["db"], "execute"> };

const rollupBuckets = async (context: WorkerContext, bucketMinutes: number, lookbackHours: number) => {
  const run = async (target: BucketContext) => {
    await rollupStreamViewerBuckets(target, bucketMinutes, lookbackHours);
    await rollupStreamMessageBuckets(target, bucketMinutes, lookbackHours);
    await rollupStreamMembershipBuckets(target, bucketMinutes, lookbackHours);
    await rollupStreamEventBuckets(target, bucketMinutes, lookbackHours);
  };
  // No bucket in a normal rolling window can overlap the seven-day archive cutoff.
  if (lookbackHours * 60 + bucketMinutes <= 7 * 24 * 60) return run(context);

  for (;;) {
    const complete = await context.db.transaction(async db => {
      const result = await db.execute<{ moved: number }>(sql`
        select open_stream_history('activity', ${bucketMinutes},
          date_bin(make_interval(mins => ${bucketMinutes}), now() - make_interval(hours => ${lookbackHours}), timestamptz '1970-01-01')) as moved
      `);
      if (result.rows[0]!.moved > 0) return false;
      // The final transaction holds the control row until all four updates finish.
      await run({ db });
      return true;
    });
    if (complete) return;
  }
};

const rollupDays = async (context: WorkerContext, lookbackHours: number) => {
  await rollupChannelDailyStreams(context, lookbackHours);
  await rollupChannelDailyViewers(context, lookbackHours);
  await rollupChannelDailyMessages(context, lookbackHours);
  await rollupChatterDaily(context, lookbackHours);
};

const repairHistoricalBoundaries = async (context: WorkerContext, bucketMinutes: number) => {
  const [completed] = await context.db.select({ id: ingestionRuns.id }).from(ingestionRuns)
    .where(and(eq(ingestionRuns.jobType, boundaryRepairJobType), eq(ingestionRuns.status, "succeeded"))).limit(1);
  if (completed != null) return;

  await runWithIngestionRecord(context.db, boundaryRepairJobType, async () => {
    const { rows } = await context.db.execute<{ lookback_hours: number }>(sql`
      select greatest(1, ceil(extract(epoch from (now() - min(first_at))) / 3600) + 1)::int as lookback_hours
      from (
        select min(started_at) as first_at from stream_sessions
        union all select min(observed_at) from stream_snapshot_history
        union all select min(coalesce(sent_at, received_at)) from chat_history
        union all select min(received_at) from chat_history
        union all select min(coalesce(event_at, received_at)) from chat_membership_events
        union all select min(occurred_at) from channel_events
      ) as sources
    `);
    const lookbackHours = rows[0]!.lookback_hours;
    const resolutions = await context.db.execute<{ bucket_minutes: number }>(sql`
      select bucket_minutes from stream_activity_buckets
      union select bucket_minutes from activity_history_blocks
      union select ${bucketMinutes}::int
    `);
    for (const resolution of resolutions.rows) {
      await rollupBuckets(context, resolution.bucket_minutes, lookbackHours);
    }
    await rollupDays(context, lookbackHours);
    return { lookbackHours, bucketMinutes: resolutions.rows.map((row) => row.bucket_minutes) };
  }, () => true); // This success row is the durable repair marker and must never be sampled out.
};

const rollupStreamViewerBuckets = async (context: BucketContext, bucketMinutes: number, lookbackHours: number) => {
  await context.db.execute(sql`
    insert into stream_activity_buckets (
      twitch_stream_id,
      bucket_start,
      bucket_minutes,
      viewer_count_min,
      viewer_count_max,
      viewer_count_avg,
      updated_at
    )
    select
      twitch_stream_id,
      date_bin(make_interval(mins => ${bucketMinutes}), observed_at, timestamptz '1970-01-01') as bucket_start,
      ${bucketMinutes} as bucket_minutes,
      min(viewer_count)::int as viewer_count_min,
      max(viewer_count)::int as viewer_count_max,
      round(avg(viewer_count))::int as viewer_count_avg,
      now() as updated_at
    from viewer_samples_since(date_bin(make_interval(mins => ${bucketMinutes}), now() - make_interval(hours => ${lookbackHours}), timestamptz '1970-01-01'))
    where viewer_count is not null
    group by twitch_stream_id, bucket_start
    on conflict (twitch_stream_id, bucket_start, bucket_minutes) do update set
      viewer_count_min = excluded.viewer_count_min,
      viewer_count_max = excluded.viewer_count_max,
      viewer_count_avg = excluded.viewer_count_avg,
      updated_at = now()
    where (
      stream_activity_buckets.viewer_count_min,
      stream_activity_buckets.viewer_count_max,
      stream_activity_buckets.viewer_count_avg
    ) is distinct from (
      excluded.viewer_count_min,
      excluded.viewer_count_max,
      excluded.viewer_count_avg
    )
  `);
};

const rollupStreamMessageBuckets = async (context: BucketContext, bucketMinutes: number, lookbackHours: number) => {
  await context.db.execute(sql`
    insert into stream_activity_buckets (
      twitch_stream_id,
      bucket_start,
      bucket_minutes,
      message_count,
      active_chatter_count,
      updated_at
    )
    select
      twitch_stream_id,
      date_bin(make_interval(mins => ${bucketMinutes}), coalesce(sent_at, received_at), timestamptz '1970-01-01') as bucket_start,
      ${bucketMinutes} as bucket_minutes,
      count(*)::int as message_count,
      count(distinct chatter_user_id)::int as active_chatter_count,
      now() as updated_at
    from chat_history
    where twitch_stream_id is not null
      and coalesce(sent_at, received_at) >= date_bin(make_interval(mins => ${bucketMinutes}), now() - make_interval(hours => ${lookbackHours}), timestamptz '1970-01-01')
    group by twitch_stream_id, bucket_start
    on conflict (twitch_stream_id, bucket_start, bucket_minutes) do update set
      message_count = excluded.message_count,
      active_chatter_count = excluded.active_chatter_count,
      updated_at = now()
    where (
      stream_activity_buckets.message_count,
      stream_activity_buckets.active_chatter_count
    ) is distinct from (
      excluded.message_count,
      excluded.active_chatter_count
    )
  `);
};

const rollupStreamMembershipBuckets = async (context: BucketContext, bucketMinutes: number, lookbackHours: number) => {
  await context.db.execute(sql`
    insert into stream_activity_buckets (
      twitch_stream_id,
      bucket_start,
      bucket_minutes,
      join_count,
      part_count,
      updated_at
    )
    select
      encode_external_key(twitch_stream_id),
      date_bin(make_interval(mins => ${bucketMinutes}), coalesce(event_at, received_at), timestamptz '1970-01-01') as bucket_start,
      ${bucketMinutes} as bucket_minutes,
      count(*) filter (where event_type = 'join')::int as join_count,
      count(*) filter (where event_type = 'part')::int as part_count,
      now() as updated_at
    from chat_membership_events
    where twitch_stream_id is not null
      and coalesce(event_at, received_at) >= date_bin(make_interval(mins => ${bucketMinutes}), now() - make_interval(hours => ${lookbackHours}), timestamptz '1970-01-01')
    group by twitch_stream_id, bucket_start
    on conflict (twitch_stream_id, bucket_start, bucket_minutes) do update set
      join_count = excluded.join_count,
      part_count = excluded.part_count,
      updated_at = now()
    where (
      stream_activity_buckets.join_count,
      stream_activity_buckets.part_count
    ) is distinct from (
      excluded.join_count,
      excluded.part_count
    )
  `);
};

const rollupStreamEventBuckets = async (context: BucketContext, bucketMinutes: number, lookbackHours: number) => {
  await context.db.execute(sql`
    with event_counts as (
      select
        twitch_stream_id,
        date_bin(make_interval(mins => ${bucketMinutes}), occurred_at, timestamptz '1970-01-01') as bucket_start,
        event_type,
        count(*)::int as event_count
      from channel_events
      where twitch_stream_id is not null
        and occurred_at >= date_bin(make_interval(mins => ${bucketMinutes}), now() - make_interval(hours => ${lookbackHours}), timestamptz '1970-01-01')
      group by twitch_stream_id, bucket_start, event_type
    )
    insert into stream_activity_buckets (
      twitch_stream_id,
      bucket_start,
      bucket_minutes,
      event_counts,
      updated_at
    )
    select
      encode_external_key(twitch_stream_id),
      bucket_start,
      ${bucketMinutes} as bucket_minutes,
      jsonb_object_agg(event_type, event_count) as event_counts,
      now() as updated_at
    from event_counts
    group by twitch_stream_id, bucket_start
    on conflict (twitch_stream_id, bucket_start, bucket_minutes) do update set
      event_counts = excluded.event_counts,
      updated_at = now()
    where stream_activity_buckets.event_counts is distinct from excluded.event_counts
  `);
};

const rollupChannelDailyStreams = async (context: WorkerContext, lookbackHours: number) => {
  await context.db.execute(sql`
    insert into channel_daily_stats (
      broadcaster_user_id,
      day,
      stream_count,
      live_seconds,
      updated_at
    )
    select
      broadcaster_user_id,
      to_char(started_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      count(*)::int as stream_count,
      sum(greatest(0, extract(epoch from (coalesce(ended_at, last_seen_live_at, started_at) - started_at))))::int as live_seconds,
      now() as updated_at
    from stream_sessions
    where started_at >= date_trunc('day', now() - make_interval(hours => ${lookbackHours}), 'UTC')
    group by broadcaster_user_id, day
    on conflict (broadcaster_user_id, day) do update set
      stream_count = excluded.stream_count,
      live_seconds = excluded.live_seconds,
      updated_at = now()
    where (
      channel_daily_stats.stream_count,
      channel_daily_stats.live_seconds
    ) is distinct from (
      excluded.stream_count,
      excluded.live_seconds
    )
  `);
};

const rollupChannelDailyViewers = async (context: WorkerContext, lookbackHours: number) => {
  await context.db.execute(sql`
    insert into channel_daily_stats (
      broadcaster_user_id,
      day,
      stream_count,
      live_seconds,
      viewer_count_max,
      viewer_count_avg,
      updated_at
    )
    select
      decode_external_key(broadcaster_user_id),
      to_char(observed_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      0 as stream_count,
      0 as live_seconds,
      max(viewer_count)::int as viewer_count_max,
      round(avg(viewer_count))::int as viewer_count_avg,
      now() as updated_at
    from viewer_samples_since(date_trunc('day', now() - make_interval(hours => ${lookbackHours}), 'UTC'))
    where viewer_count is not null
    group by broadcaster_user_id, day
    on conflict (broadcaster_user_id, day) do update set
      viewer_count_max = excluded.viewer_count_max,
      viewer_count_avg = excluded.viewer_count_avg,
      updated_at = now()
    where (
      channel_daily_stats.viewer_count_max,
      channel_daily_stats.viewer_count_avg
    ) is distinct from (
      excluded.viewer_count_max,
      excluded.viewer_count_avg
    )
  `);
};

const rollupChannelDailyMessages = async (context: WorkerContext, lookbackHours: number) => {
  await context.db.execute(sql`
    insert into channel_daily_stats (
      broadcaster_user_id,
      day,
      stream_count,
      live_seconds,
      message_count,
      updated_at
    )
    select
      decode_external_key(broadcaster_user_id),
      to_char(received_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      0 as stream_count,
      0 as live_seconds,
      count(*)::int as message_count,
      now() as updated_at
    from chat_history
    where received_at >= date_trunc('day', now() - make_interval(hours => ${lookbackHours}), 'UTC')
    group by broadcaster_user_id, day
    on conflict (broadcaster_user_id, day) do update set
      message_count = excluded.message_count,
      updated_at = now()
    where channel_daily_stats.message_count is distinct from excluded.message_count
  `);
};

const rollupChatterDaily = async (context: WorkerContext, lookbackHours: number) => {
  await context.db.execute(sql`
    insert into chatter_daily_stats (
      chatter_user_id,
      day,
      message_count,
      channels_active,
      active_minutes,
      summary,
      updated_at
    )
    select
      decode_external_key(chatter_user_id),
      to_char(received_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      count(*)::int as message_count,
      count(distinct broadcaster_user_id)::int as channels_active,
      count(distinct date_trunc('minute', received_at))::int as active_minutes,
      jsonb_build_object('source', 'chat_messages') as summary,
      now() as updated_at
    from chat_history
    where chatter_user_id is not null
      and received_at >= date_trunc('day', now() - make_interval(hours => ${lookbackHours}), 'UTC')
    group by chatter_user_id, day
    on conflict (chatter_user_id, day) do update set
      message_count = excluded.message_count,
      channels_active = excluded.channels_active,
      active_minutes = excluded.active_minutes,
      summary = excluded.summary,
      updated_at = now()
    where (
      chatter_daily_stats.message_count,
      chatter_daily_stats.channels_active,
      chatter_daily_stats.active_minutes,
      chatter_daily_stats.summary
    ) is distinct from (
      excluded.message_count,
      excluded.channels_active,
      excluded.active_minutes,
      excluded.summary
    )
  `);
};
