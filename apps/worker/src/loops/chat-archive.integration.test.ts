import { afterAll, describe, expect, it } from "vitest";
import { chatMessages, createDb } from "@twitch-tracker/db";
import { parseIrcLine } from "@twitch-tracker/twitch";
import { readCommunityInput } from "../community-input.js";
import { persistRawIrcMessage } from "./irc.js";

const url = process.env.TEST_DATABASE_URL;
if (url && !new URL(url).pathname.toLowerCase().includes("test")) throw new Error("A dedicated test database is required");
const database = url ? createDb(url) : null;

describe.skipIf(!database)("IRC and community history across archive batches", () => {
  if (!database) return;
  const { db, pool } = database;
  afterAll(async () => { await pool.end(); });

  it("preserves concurrent shared copies and their original wire timestamps for a new chatter", async () => {
    await pool.query(`truncate twitch_users,raw_irc_records cascade;
      insert into twitch_users(twitch_user_id,login) values ('101','left'),('102','right')`);
    const bot = (await pool.query("insert into bot_accounts(login) values('shared-bot') returning id")).rows[0].id;
    await Promise.all(Array.from({ length: 32 }, (_, i) => persistRawIrcMessage(db, bot, "shared-bot",
      parseIrcLine(`@id=copy-${i};user-id=${500 + Math.floor(i / 2)};source-room-id=101 :person!person@host PRIVMSG #${i % 2 ? "right" : "left"} :hello`), bot)));
    expect((await pool.query(`select count(*)::int as messages,count(distinct m.chatter_user_id)::int as users,
      count(distinct r.id)::int as wires,count(distinct m.broadcaster_user_id)::int as channels
      from chat_history m join raw_irc_records r on r.id=m.raw_irc_message_id
      where m.received_at=r.received_at and m.shared_chat_source_channel_id=encode_external_key('101')`)).rows)
      .toEqual([{ messages: 32, users: 16, wires: 32, channels: 2 }]);
  });

  it("counts mixed history once and applies moderator events to both storage paths", async () => {
    await pool.query(`truncate twitch_users,raw_irc_records cascade;
      insert into twitch_users(twitch_user_id,login) values ('channel','channel'), ('a','a'), ('b','b');
      insert into stream_sessions(twitch_stream_id,broadcaster_user_id,started_at,is_finnish_eligible)
      values('stream','channel','2020-01-01',true)`);
    const bot = (await pool.query("insert into bot_accounts(login) values('bot') returning id")).rows[0].id;
    const event = (line: string) => persistRawIrcMessage(db, bot, "bot", parseIrcLine(line), bot);
    await db.insert(chatMessages).values(["a","a","b","a"].map((id,i) => ({
      broadcasterUserId: "channel", twitchStreamId: "stream", chatterUserId: id, chatterLogin: id,
      twitchMessageId: "id-" + i, receivedAt: new Date(Date.UTC(2020,0,1,1,i)), unrelayedSource: true, rawText: "hi"
    })));
    const claim = { owner: "test", requestVersion: 0, privacyVersion: 0, previous: null,
      windowStart: new Date("2020-01-01Z"), windowEnd: new Date("2020-01-02Z") };
    const before = await readCommunityInput(db, claim);
    expect(before.memberships).toEqual([{ chatterId: "a", channelId: "channel", weight: 1 }]);
    await pool.query("update chat_archive_control set enabled=true");
    try {
      expect((await pool.query("select pack_chat_history(3) n")).rows[0].n).toBe(3);
    } finally { await pool.query("update chat_archive_control set enabled=false"); }
    expect(await readCommunityInput(db, claim)).toEqual(before);
    await event("@target-msg-id=id-1;tmi-sent-ts=1578009600000 :tmi.twitch.tv CLEARMSG #channel :hi");
    await event("@target-user-id=a;tmi-sent-ts=1578009600000 :tmi.twitch.tv CLEARCHAT #channel :a");
    const flags = async () => (await pool.query(`select deleted_at is not null as deleted, cleared_at is not null as cleared
      from chat_history order by received_at`)).rows;
    expect(await flags()).toEqual([
      { deleted: false, cleared: true }, { deleted: true, cleared: true },
      { deleted: false, cleared: false }, { deleted: false, cleared: true }
    ]);
    await event("@tmi-sent-ts=1578009600001 :tmi.twitch.tv CLEARCHAT #channel");
    await pool.query("select unpack_chat_history(16)");
    expect((await flags()).map(row => row.cleared)).toEqual([true,true,true,true]);

    await event("@id=arrival;user-id=a :a!a@a.tmi.twitch.tv PRIVMSG #channel :queued");
    expect((await pool.query(`select m.received_at=r.received_at as same_arrival
      from chat_history m join raw_irc_records r on r.id=m.raw_irc_message_id
      where m.twitch_message_id=encode_chat_message_id('arrival')`)).rows).toEqual([{ same_arrival: true }]);
  });
});
