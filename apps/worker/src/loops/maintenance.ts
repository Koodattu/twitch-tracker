import { createChatAssignmentControl, expireChatWire, expireMembershipWire, rollupExpiredMembership } from "@twitch-tracker/db";
import { sql } from "drizzle-orm";
import type { WorkerContext } from "../worker.js";
import { startIntervalLoop } from "./common.js";

export const runMaintenanceLoop = (context: WorkerContext) => {
  const assignments = createChatAssignmentControl(context.db);

  return startIntervalLoop({
    name: "maintenance",
    intervalMs: context.config.MAINTENANCE_INTERVAL_MS,
    context,
    run: async () => {
      const membershipRollup = await rollupExpiredMembership(context.db);
      const expiredMembershipWireRecords = await expireMembershipWire(context.db);
      let expiredChatWireRecords = 0;
      for (let batch = 0; batch < 5; batch++) {
        const expired = await expireChatWire(context.db);
        expiredChatWireRecords += expired;
        if (expired < 1000) break;
      }
      const rawPayloadRetentionDays = context.config.RAW_PAYLOAD_RETENTION_DAYS;
      const staleAssignmentGraceMinutes = context.config.STALE_ASSIGNMENT_GRACE_MINUTES;

      const redactedRawHelixResponses = await context.db.execute(sql`
        update raw_helix_responses
        set request_params = '{}'::jsonb,
            response_json = null,
            pagination = '{}'::jsonb,
            rate_limit_headers = '{}'::jsonb,
            updated_at = now()
        where status_code between 200 and 299
          and observed_at < now() - (${rawPayloadRetentionDays} * interval '1 day')
          and (
            request_params <> '{}'::jsonb
            or response_json is not null
            or pagination <> '{}'::jsonb
            or rate_limit_headers <> '{}'::jsonb
          )
      `);

      const closedStaleAssignments = await assignments.closeEndedStreams({
        graceMinutes: staleAssignmentGraceMinutes,
        observedAt: new Date()
      });

      const compactedRawIrcMessages = await context.db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '2s'`);
        await tx.execute(sql`set local statement_timeout = '30s'`);
        return (await tx.execute<{ count: number }>(sql`
          select compact_raw_irc_window(now() - interval '1 day') as count
        `)).rows[0]!.count;
      });

      const archivedChat = await context.db.transaction(async tx => {
        await tx.execute(sql`set local lock_timeout = '2s'`);
        await tx.execute(sql`set local statement_timeout = '5s'`);
        return (await tx.execute<{ count: number }>(sql`select pack_chat_history(1024, true) as count`)).rows[0]!.count;
      });

      const packStreams = (kind: "viewers" | "activity" | "membership") => context.db.transaction(async tx => {
        await tx.execute(sql`set local lock_timeout = '2s'`);
        await tx.execute(sql`set local statement_timeout = '5s'`);
        const query = kind === "membership" ? sql`select pack_membership_history(32, true) as count`
          : sql`select pack_stream_history(${kind}, 32, true) as count`;
        return (await tx.execute<{ count: number }>(query)).rows[0]!.count;
      });

      return {
        archivedViewers: await packStreams("viewers"),
        archivedActivity: await packStreams("activity"),
        archivedMembership: await packStreams("membership"),
        membershipRollup,
        expiredMembershipWireRecords,
        expiredChatWireRecords,
        archivedChat,
        rawPayloadRetentionDays,
        compactedRawIrcMessages,
        staleAssignmentGraceMinutes,
        redactedRawHelixResponses: rowCount(redactedRawHelixResponses),
        closedStaleAssignments
      };
    }
  });
};

const rowCount = (result: unknown): number | null => {
  if (typeof result !== "object" || result == null || !("rowCount" in result)) {
    return null;
  }

  const value = (result as { rowCount?: unknown }).rowCount;
  return typeof value === "number" ? value : null;
};
