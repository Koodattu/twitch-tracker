import { sql } from "drizzle-orm";
import type { WorkerContext } from "../worker.js";

export const packScheduledHistory = (context: WorkerContext, kind: "viewers" | "activity" | "membership") =>
  context.db.transaction(async tx => {
    await tx.execute(sql`set local lock_timeout = '2s'`);
    await tx.execute(sql`set local statement_timeout = '5s'`);
    const query = kind === "membership" ? sql`select pack_membership_history(64, true) as count`
      : sql`select pack_stream_history(${kind}, 64, true) as count`;
    return (await tx.execute<{ count: number }>(query)).rows[0]!.count;
  });
