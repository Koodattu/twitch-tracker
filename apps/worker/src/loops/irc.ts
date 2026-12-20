import {
  botAccounts,
  chatMessages,
  channelEvents,
  createChatAssignmentControl,
  rawIrcMessages,
  streamSessions,
  twitchUsers,
  type DbClient
} from "@twitch-tracker/db";
import { parseIrcLine, SocketIrcAdapter, type ParsedIrcMessage, type TwitchIrcAdapter } from "@twitch-tracker/twitch";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { resolveBotCredentialsPool, type ResolvedBotAccountCredentials } from "../bot-auth.js";
import type { WorkerContext } from "../worker.js";
import { startIntervalLoop } from "./common.js";
import { randomUUID } from "node:crypto";
import { findMembershipIdentity } from "./membership-identity.js";

const staleJoiningTimeoutMs = 2 * 60 * 1000;
const unavailableAfterConsecutiveDisconnects = 3;

type BotConnection = {
  id: string;
  adapter: TwitchIrcAdapter;
  connected: boolean;
  login: string;
  pendingMessages: Set<Promise<void>>;
  disconnecting: Promise<void> | null;
};

export const runIrcLoop = (context: WorkerContext) => {
  const assignments = createChatAssignmentControl(context.db);
  const connections = new Map<string, BotConnection>();
  const consecutiveDisconnects = new Map<string, number>();

  const markConnectionHealthy = async (botAccountId: string) => {
    consecutiveDisconnects.delete(botAccountId);
    await setBotHealthStatus(context.db, botAccountId, "ok");
  };

  const recordUnexpectedDisconnect = async (botAccountId: string) => {
    const count = (consecutiveDisconnects.get(botAccountId) ?? 0) + 1;
    consecutiveDisconnects.set(botAccountId, count);
    if (count >= unavailableAfterConsecutiveDisconnects) {
      await setBotHealthStatus(context.db, botAccountId, "irc_unavailable");
    }
  };

  const disconnectConnection = async (botAccountId: string, reason: string) => {
    const connection = connections.get(botAccountId);
    if (connection == null) {
      return;
    }

    await connection.adapter.disconnect(reason);
    await connection.disconnecting;
  };

  const ensureConnection = async (bot: ResolvedBotAccountCredentials & { accessToken: string }) => {
    const existing = connections.get(bot.botAccountId);
    if (existing != null && existing.login === bot.login && existing.connected) {
      return existing;
    }
    if (existing != null) {
      await disconnectConnection(bot.botAccountId, "bot_account_changed");
    }

    // Persisted room membership belongs to the previous socket, even after an unclean exit.
    await assignments.record({
      type: "socket_disconnected",
      botAccountId: bot.botAccountId,
      reason: "irc_connection_starting",
      observedAt: new Date()
    });
    // An unclean process exit must not extend coverage through the outage.
    await context.db.execute(sql`update membership_capture_windows set ended_at=last_seen_at
      where bot_account_id=${bot.botAccountId}::uuid and ended_at is null`);

    const adapter = new SocketIrcAdapter({
      login: bot.login,
      oauthToken: bot.accessToken,
      events: {
        connected: () => {
          connection.connected = true;
        },
        disconnected: async (reason) => {
          connection.connected = false;
          connection.disconnecting ??= (async () => {
            // A pending message can mark a room joined; requeue only after those writes finish.
            await Promise.allSettled(connection.pendingMessages);
            await context.db.execute(sql`update membership_capture_windows set ended_at=now()
              where connection_id=${connection.id}::uuid and ended_at is null`);
            if (reason === "socket_closed" || reason === "connect_failed") {
              await recordUnexpectedDisconnect(bot.botAccountId);
            }
            await assignments.record({
              type: "socket_disconnected",
              botAccountId: bot.botAccountId,
              reason,
              observedAt: new Date()
            });
            if (connections.get(bot.botAccountId) === connection) {
              connections.delete(bot.botAccountId);
            }
          })();
          await connection.disconnecting;
        },
        rawMessage: async (message) => {
          if (!connection.connected) {
            return;
          }
          const pending = (async () => {
            if (message.command === "001") {
              await markConnectionHealthy(bot.botAccountId);
            }
            await persistRawIrcMessage(context.db, bot.botAccountId, bot.login, message, connection.id);
          })();
          connection.pendingMessages.add(pending);
          try {
            await pending;
          } finally {
            connection.pendingMessages.delete(pending);
          }
          if (!connection.connected) {
            return;
          }
          if (isAuthenticationFailureNotice(message)) {
            consecutiveDisconnects.set(bot.botAccountId, unavailableAfterConsecutiveDisconnects);
            await setBotHealthStatus(context.db, bot.botAccountId, "irc_unavailable");
            await disconnectConnection(bot.botAccountId, "authentication_failed");
            return;
          }
          if (message.command === "RECONNECT") {
            await disconnectConnection(bot.botAccountId, "twitch_reconnect");
          }
        },
        error: (error) => {
          console.error(JSON.stringify({
            level: "error",
            loop: "irc",
            botLogin: bot.login,
            message: error.message
          }));
        }
      }
    });
    const connection: BotConnection = {
      id: randomUUID(),
      adapter, connected: false, login: bot.login,
      pendingMessages: new Set(), disconnecting: null
    };
    connections.set(bot.botAccountId, connection);

    try {
      await adapter.connect();
      return connection;
    } catch (error) {
      if (connections.get(bot.botAccountId) === connection) {
        connections.delete(bot.botAccountId);
      }
      await adapter.disconnect("connect_failed").catch(() => undefined);
      throw error;
    }
  };

  const completion = startIntervalLoop({
    name: "irc",
    intervalMs: context.config.ASSIGNMENT_INTERVAL_MS,
    context,
    run: async () => {
      if (!context.config.ENABLE_TWITCH_INGESTION) {
        return { activeConnections: 0, skipped: "ENABLE_TWITCH_INGESTION is false." };
      }

      const bots = await resolveBotCredentialsPool(context.db, context.config);
      const usableBots = bots.filter(
        (bot): bot is ResolvedBotAccountCredentials & { accessToken: string } => bot.accessToken != null
      );
      const usableBotById = new Map(usableBots.map((bot) => [bot.botAccountId, bot]));
      for (const [botAccountId, connection] of connections) {
        const bot = usableBotById.get(botAccountId);
        if (bot == null || bot.login !== connection.login) {
          await disconnectConnection(botAccountId, "bot_account_unavailable");
        }
      }

      let parted = 0;
      let joined = 0;
      let roomReservations = 0;
      let availableRoomSlots = 0;
      let staleJoiningRequeued = 0;
      let failedBotAccounts = 0;
      const accountResults: Array<Record<string, unknown>> = [];

      for (const bot of usableBots) {
        try {
          const connection = await ensureConnection(bot);
          const commandPlan = await assignments.planIrcCommands({
            botAccountId: bot.botAccountId,
            capacity: bot.maxJoinedRooms,
            joinRatePer10Seconds: bot.joinRatePer10Seconds,
            staleJoiningTimeoutMs,
            observedAt: new Date()
          });

          let accountParted = 0;
          for (const assignment of commandPlan.leave) {
            if (assignment.channelLogin != null) {
              await connection.adapter.part(assignment.channelLogin);
            }

            await assignments.record({
              type: "leave_processed",
              assignmentId: assignment.assignmentId,
              observedAt: new Date()
            });
            accountParted += 1;
          }

          let accountJoined = 0;
          for (const assignment of commandPlan.join) {
            if (assignment.channelLogin == null) {
              continue;
            }

            await connection.adapter.join(assignment.channelLogin);
            await assignments.record({
              type: "join_command_sent",
              assignmentId: assignment.assignmentId,
              observedAt: new Date()
            });
            accountJoined += 1;
          }

          parted += accountParted;
          joined += accountJoined;
          roomReservations += commandPlan.roomReservations;
          availableRoomSlots += commandPlan.availableRoomSlots;
          staleJoiningRequeued += commandPlan.staleJoiningRequeued;
          accountResults.push({
            botLogin: bot.login,
            botTokenSource: bot.source,
            healthStatus: bot.healthStatus,
            connected: connection.connected,
            joinCommandsSent: accountJoined,
            partCommandsSent: accountParted,
            roomReservations: commandPlan.roomReservations,
            availableRoomSlots: commandPlan.availableRoomSlots,
            staleJoiningRequeued: commandPlan.staleJoiningRequeued
          });
        } catch (error) {
          failedBotAccounts += 1;
          console.error(JSON.stringify({
            level: "error",
            loop: "irc",
            botLogin: bot.login,
            message: error instanceof Error ? error.message : String(error)
          }));
        }
      }

      return {
        activeConnections: [...connections.values()].filter((connection) => connection.connected).length,
        enabledBotAccounts: bots.length,
        usableBotAccounts: usableBots.length,
        failedBotAccounts,
        joinCommandsSent: joined,
        partCommandsSent: parted,
        roomReservations,
        availableRoomSlots,
        staleJoiningRequeued,
        accounts: accountResults
      };
    }
  });

  return completion.then(async () => {
    const botAccountIds = [...connections.keys()];
    await Promise.allSettled(
      botAccountIds.map((botAccountId) => disconnectConnection(botAccountId, "worker_shutdown"))
    );
  });
};

const setBotHealthStatus = async (db: DbClient, botAccountId: string, healthStatus: string) => {
  await db
    .update(botAccounts)
    .set({ healthStatus, updatedAt: new Date() })
    .where(and(
      eq(botAccounts.id, botAccountId),
      sql`${botAccounts.healthStatus} is distinct from ${healthStatus}`
    ));
};

const isAuthenticationFailureNotice = (message: ParsedIrcMessage) =>
  message.command === "NOTICE"
    && (message.trailing ?? "").toLowerCase().includes("authentication failed");

export const persistRawIrcMessage = async (db: DbClient, botAccountId: string, botLogin: string, message: ParsedIrcMessage, connectionId: string) => {
  const channelLogin = getChannelLogin(message);

  if (message.command === "JOIN" || message.command === "PART") {
    if (getUserLogin(message) === botLogin) {
      if (message.command === "JOIN") {
        await markAssignmentJoined(db, botAccountId, channelLogin);
        const broadcaster = await findUserByLogin(db, channelLogin);
        if (broadcaster != null) {
          const stream = await findCurrentStream(db, broadcaster.twitchUserId);
          await db.execute(sql`select record_membership_capture(${botAccountId}::uuid,${connectionId}::uuid,
            ${broadcaster.twitchUserId},${stream?.twitchStreamId ?? null},now())`);
        }
      } else {
        await markAssignmentParted(db, botAccountId, channelLogin);
        await db.execute(sql`update membership_capture_windows w set ended_at=now()
          from membership_event_contexts c join twitch_users u on u.twitch_user_id=c.broadcaster_user_id
          where w.context_id=c.id and w.connection_id=${connectionId}::uuid and u.login=${channelLogin} and w.ended_at is null`);
      }
    } else {
      await persistMembershipEvent(db, botAccountId, message, null, channelLogin, connectionId);
    }
    return;
  }

  // Timestamp the observation before any database wait. A queued write
  // must not move the message into a later activity bucket.
  const receivedAt = new Date();
  const [raw] = await db
    .insert(rawIrcMessages)
    .values({
      rawLine: message.rawLine,
      parsedCommand: message.command,
      // The wire line already contains the IRCv3 tags verbatim.
      tags: {},
      contextId: sql`get_raw_irc_context(${channelLogin}, ${botAccountId}::uuid, null)`,
      receivedAt,
      processingStatus: "processed"
    })
    .returning({ id: rawIrcMessages.id });

  if (raw == null) {
    throw new Error("Failed to persist raw IRC message.");
  }

  if (message.command === "PRIVMSG") {
    await persistChatMessage(db, botAccountId, message, raw.id, channelLogin, receivedAt);
  }

  if (message.command === "CLEARMSG" || message.command === "CLEARCHAT") {
    await db.transaction(async tx => {
      // Obtain the moderation statement's snapshot after any pending transfer.
      await tx.execute(sql`lock table chat_message_records in row exclusive mode`);
      if (message.command === "CLEARMSG") await markDeletedChatMessage(tx, message);
      else await markClearedChatMessages(tx, message, channelLogin);
    });
  }

  if (message.command === "USERNOTICE") {
    await persistUserNoticeEvent(db, message, raw.id, channelLogin);
  }

  if (message.command === "NOTICE") {
    await persistNoticeEvent(db, botAccountId, message, raw.id, channelLogin);
  }

  if (
    message.command === "ROOMSTATE" ||
    message.command === "USERSTATE"
  ) {
    await markAssignmentJoined(db, botAccountId, channelLogin);
  }
};

// Shared Chat can deliver a new account to several rooms at once. The
// derived storage_key is unique too, outside ON CONFLICT (twitch_user_id).
// Retry only the aborted autocommit upsert, never the wire or chat insert.
const retryIrcUserUpsert = async (write: () => PromiseLike<unknown>) => {
  for (let attempt = 1; ; attempt++) {
    try {
      await write();
      return;
    } catch (error) {
      const cause = error instanceof Error ? error.cause ?? error : error;
      if (attempt >= 3 || typeof cause !== "object" || cause == null || !("code" in cause)) throw error;
      const keyRace = cause.code === "23505" && "constraint" in cause
        && cause.constraint === "twitch_users_storage_key_unique";
      if (!keyRace && cause.code !== "40P01") throw error;
    }
  }
};

const persistChatMessage = async (
  db: DbClient,
  botAccountId: string,
  message: ParsedIrcMessage,
  rawIrcMessageId: string,
  channelLogin: string | null,
  receivedAt: Date
) => {
  const broadcaster = await findUserByLogin(db, channelLogin);
  if (broadcaster == null) {
    return;
  }

  const chatterUserId = message.tags["user-id"];
  const chatterLogin = getUserLogin(message);
  if (chatterUserId != null) {
    await retryIrcUserUpsert(() => db
      .insert(twitchUsers)
      .values({
        twitchUserId: chatterUserId,
        login: chatterLogin,
        displayName: message.tags["display-name"] ?? chatterLogin,
        firstSeenAt: new Date(),
        lastSeenAt: new Date()
      })
      .onConflictDoUpdate({
        target: twitchUsers.twitchUserId,
        set: {
          login: chatterLogin,
          displayName: message.tags["display-name"] ?? chatterLogin,
          lastSeenAt: new Date(),
          updatedAt: new Date()
        }
      }));
  }

  const currentStream = await findCurrentStream(db, broadcaster.twitchUserId);
  const messageId = message.tags.id ?? rawIrcMessageId;
  const sentAt = parseTmiTimestamp(message.tags["tmi-sent-ts"]);

  await db
    .insert(chatMessages)
    .values({
      twitchMessageId: messageId,
      broadcasterUserId: broadcaster.twitchUserId,
      twitchStreamId: currentStream?.twitchStreamId ?? null,
      chatterUserId: chatterUserId ?? null,
      chatterLogin,
      source: "irc",
      sentAt,
      receivedAt,
      messageType: "privmsg",
      rawText: message.trailing,
      badges: parseBadgeTag(message.tags.badges),
      emotes: { raw: message.tags.emotes ?? "" },
      replyParentMessageId: message.tags["reply-parent-msg-id"] ?? null,
      sharedChatSourceChannelId: message.tags["source-room-id"] || null,
      unrelayedSource: message.rawLine.startsWith("@") && !/(?:^@|;)source-room-id=[^;]+/.test(message.rawLine.split(" ", 1)[0]!),
      rawIrcMessageId
    })
    .onConflictDoNothing();

  await touchAssignmentActivity(db, botAccountId, broadcaster.twitchUserId, {
    lastMessageAt: sentAt ?? receivedAt
  });
};

export const persistMembershipEvent = async (
  db: DbClient,
  botAccountId: string,
  message: ParsedIrcMessage,
  rawIrcMessageId: string | null,
  channelLogin: string | null,
  connectionId?: string
) => {
  const broadcaster = await findUserByLogin(db, channelLogin);
  if (broadcaster == null) {
    return;
  }

  const currentStream = await findCurrentStream(db, broadcaster.twitchUserId);
  const eventAt = new Date();
  const chatterLogin = getUserLogin(message);
  await db.transaction(async (tx) => {
    await tx.execute(sql`select id from community_map_state where id = 'current' for share`);
    const restricted = await tx.execute(sql`
      select 1 from subject_privacy_states p join twitch_users u on u.twitch_user_id = p.twitch_user_id
      where u.login = ${chatterLogin} and (p.tracking_opted_out or p.data_deleted_at is not null) limit 1
    `);
    if (restricted.rows.length > 0) return;
    const chatterUserId = await findMembershipIdentity(tx, chatterLogin, eventAt);
    const capture = connectionId == null ? null : (await tx.execute<{ id: number }>(sql`
      select record_membership_capture(${botAccountId}::uuid,${connectionId}::uuid,
        ${broadcaster.twitchUserId},${currentStream?.twitchStreamId ?? null},${eventAt}) as id
    `)).rows[0]!.id;
    await tx.execute(sql`select id from insert_captured_membership_event(
      ${broadcaster.twitchUserId}, ${chatterUserId}, ${chatterLogin}, ${currentStream?.twitchStreamId ?? null},
      ${message.command === "JOIN" ? "join" : "part"}::chat_membership_event_type,
      ${eventAt}::timestamptz, ${chatterUserId == null ? null : eventAt}::timestamptz, decode('','hex'), ${rawIrcMessageId}::uuid, ${capture}::int
    )`);
  });

  await touchAssignmentActivity(db, botAccountId, broadcaster.twitchUserId, {
    lastMembershipEventAt: eventAt
  });
};

const markAssignmentJoined = async (db: DbClient, botAccountId: string, channelLogin: string | null) => {
  const broadcaster = await findUserByLogin(db, channelLogin);
  if (broadcaster == null) {
    return;
  }

  await createChatAssignmentControl(db).record({
    type: "room_observed",
    botAccountId,
    broadcasterUserId: broadcaster.twitchUserId,
    observedAt: new Date()
  });
};

const markAssignmentParted = async (db: DbClient, botAccountId: string, channelLogin: string | null) => {
  const broadcaster = await findUserByLogin(db, channelLogin);
  if (broadcaster == null) {
    return;
  }

  await createChatAssignmentControl(db).record({
    type: "room_parted",
    botAccountId,
    broadcasterUserId: broadcaster.twitchUserId,
    observedAt: new Date()
  });
};

const touchAssignmentActivity = async (
  db: DbClient,
  botAccountId: string,
  broadcasterUserId: string,
  values: {
    lastMessageAt?: Date;
    lastMembershipEventAt?: Date;
  }
) => {
  await createChatAssignmentControl(db).record({
    type: "room_observed",
    botAccountId,
    broadcasterUserId,
    observedAt: new Date(),
    ...(values.lastMessageAt == null ? {} : { lastMessageAt: values.lastMessageAt }),
    ...(values.lastMembershipEventAt == null ? {} : { lastMembershipEventAt: values.lastMembershipEventAt })
  });
};

const markDeletedChatMessage = async (db: Pick<DbClient, "execute">, message: ParsedIrcMessage) => {
  const targetMessageId = message.tags["target-msg-id"];
  if (targetMessageId == null || targetMessageId === "") {
    return;
  }

  const deletedAt = parseTmiTimestamp(message.tags["tmi-sent-ts"]) ?? new Date();
  await db.execute(sql`
    with archived as (
      update chat_archive_entries set deleted_at = ${deletedAt}, updated_at = now()
      where twitch_message_id = encode_chat_message_id(${targetMessageId})
    )
    update chat_message_records set deleted_at = ${deletedAt},
      updated_at = ${new Date()}
    where twitch_message_id = encode_chat_message_id(${targetMessageId})
  `);
};

const markClearedChatMessages = async (db: Pick<DbClient, "select" | "execute">, message: ParsedIrcMessage, channelLogin: string | null) => {
  const broadcaster = await findUserByLogin(db, channelLogin);
  if (broadcaster == null) {
    return;
  }

  const currentStream = await findCurrentStream(db, broadcaster.twitchUserId);
  if (currentStream == null) {
    return;
  }

  const clearedAt = parseTmiTimestamp(message.tags["tmi-sent-ts"]) ?? new Date();
  const targetUserId = message.tags["target-user-id"];
  await db.execute(sql`
    with archived as (
      update chat_archive_entries e set cleared_at = ${clearedAt}, updated_at = now()
      from chat_archive_blocks b where b.id=e.block_id
        and b.broadcaster_user_id = encode_external_key(${broadcaster.twitchUserId})
        and b.twitch_stream_id = encode_external_key(${currentStream.twitchStreamId})
        and e.received_at <= ${clearedAt}
        and (${targetUserId ?? null}::text is null or e.chatter_user_id = encode_external_key(${targetUserId ?? null}))
    )
    update chat_message_records
    set cleared_at = ${clearedAt},
        updated_at = now()
    where broadcaster_user_id = encode_external_key(${broadcaster.twitchUserId})
      and twitch_stream_id = encode_external_key(${currentStream.twitchStreamId})
      and received_at <= ${clearedAt}
      and (${targetUserId ?? null}::text is null or chatter_user_id = encode_external_key(${targetUserId ?? null}))
  `);
};

const persistUserNoticeEvent = async (db: DbClient, message: ParsedIrcMessage, rawIrcMessageId: string, channelLogin: string | null) => {
  const broadcaster = await findUserByLogin(db, channelLogin);
  if (broadcaster == null) {
    return;
  }

  const actorUserId = message.tags["user-id"] ?? null;
  if (actorUserId != null) {
    await upsertObservedTwitchUser(db, {
      twitchUserId: actorUserId,
      login: message.tags.login ?? getUserLogin(message),
      displayName: message.tags["display-name"] ?? message.tags.login ?? getUserLogin(message)
    });
  }

  const currentStream = await findCurrentStream(db, broadcaster.twitchUserId);
  const eventType = `irc.usernotice.${message.tags["msg-id"] ?? "unknown"}`;
  await db
    .insert(channelEvents)
    .values({
      eventType,
      broadcasterUserId: broadcaster.twitchUserId,
      twitchStreamId: currentStream?.twitchStreamId ?? null,
      actorUserId,
      occurredAt: parseTmiTimestamp(message.tags["tmi-sent-ts"]) ?? new Date(),
      source: "irc",
      sourceEventId: message.tags.id ?? rawIrcMessageId,
      rawIrcMessageId
    })
    .onConflictDoNothing({
      target: [channelEvents.source, channelEvents.eventType, channelEvents.sourceEventId]
    });
};

const persistNoticeEvent = async (
  db: DbClient,
  botAccountId: string,
  message: ParsedIrcMessage,
  rawIrcMessageId: string,
  channelLogin: string | null
) => {
  const msgId = message.tags["msg-id"] ?? "unknown";
  const broadcaster = await findUserByLogin(db, channelLogin);
  if (broadcaster != null) {
    const currentStream = await findCurrentStream(db, broadcaster.twitchUserId);
    await db
      .insert(channelEvents)
      .values({
        eventType: `irc.notice.${msgId}`,
        broadcasterUserId: broadcaster.twitchUserId,
        twitchStreamId: currentStream?.twitchStreamId ?? null,
        actorUserId: null,
        occurredAt: new Date(),
        source: "irc",
        sourceEventId: `${rawIrcMessageId}:${msgId}`,
        rawIrcMessageId
      })
      .onConflictDoNothing({
        target: [channelEvents.source, channelEvents.eventType, channelEvents.sourceEventId]
      });

    if (isAssignmentBlockingNotice(msgId)) {
      const error = `IRC NOTICE ${msgId}: ${message.trailing ?? ""}`.trim();
      await createChatAssignmentControl(db).record({
        type: "assignment_failed",
        botAccountId,
        broadcasterUserId: broadcaster.twitchUserId,
        error,
        observedAt: new Date()
      });
    }
  }
};

const upsertObservedTwitchUser = async (
  db: DbClient,
  input: { twitchUserId: string; login: string | null; displayName: string | null }
) => {
  const now = new Date();
  const updateSet: Partial<typeof twitchUsers.$inferInsert> = {
    lastSeenAt: now,
    updatedAt: now
  };
  if (input.login != null) {
    updateSet.login = input.login;
  }
  if (input.displayName != null) {
    updateSet.displayName = input.displayName;
  }

  await retryIrcUserUpsert(() => db
    .insert(twitchUsers)
    .values({
      twitchUserId: input.twitchUserId,
      login: input.login,
      displayName: input.displayName,
      firstSeenAt: now,
      lastSeenAt: now,
      updatedAt: now
    })
    .onConflictDoUpdate({
      target: twitchUsers.twitchUserId,
      set: updateSet
    }));
};

const isAssignmentBlockingNotice = (msgId: string) => {
  return ["msg_banned", "msg_channel_blocked", "msg_channel_suspended", "tos_ban"].includes(msgId);
};

const findUserByLogin = async (db: Pick<DbClient, "select">, login: string | null) => {
  if (login == null) {
    return null;
  }

  const [user] = await db
    .select({ twitchUserId: twitchUsers.twitchUserId })
    .from(twitchUsers)
    .where(eq(twitchUsers.login, login.toLowerCase()))
    .limit(1);

  return user ?? null;
};

const findCurrentStream = async (db: Pick<DbClient, "select">, broadcasterUserId: string) => {
  const [stream] = await db
    .select({ twitchStreamId: streamSessions.twitchStreamId })
    .from(streamSessions)
    .where(and(eq(streamSessions.broadcasterUserId, broadcasterUserId), isNull(streamSessions.endedAt)))
    .orderBy(desc(streamSessions.lastSeenLiveAt))
    .limit(1);

  return stream ?? null;
};

const getChannelLogin = (message: ParsedIrcMessage): string | null => {
  const channelParam = message.params.find((param) => param.startsWith("#"));
  return channelParam == null ? null : channelParam.slice(1).toLowerCase();
};

const getUserLogin = (message: ParsedIrcMessage): string | null => {
  if (message.prefix == null) {
    return null;
  }

  const [login] = message.prefix.split("!", 2);
  return login == null || login === "" ? null : login.toLowerCase();
};

const parseTmiTimestamp = (value: string | undefined): Date | null => {
  if (value == null || value === "") {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? new Date(parsed) : null;
};

const parseBadgeTag = (value: string | undefined): Record<string, string> => {
  if (value == null || value === "") {
    return {};
  }

  return Object.fromEntries(
    value.split(",").flatMap((badge) => {
      const [name, version] = badge.split("/", 2);
      return name == null || name === "" ? [] : [[name, version ?? ""]];
    })
  );
};

export const parseRawIrcForTest = parseIrcLine;
