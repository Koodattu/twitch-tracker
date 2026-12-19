import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatHistory, chatMessages, createDb } from "./index.js";

const url = process.env.TEST_DATABASE_URL;
if (url && !new URL(url).pathname.includes("test")) throw new Error("A dedicated test database is required");
const database = url ? createDb(url) : null;

describe.skipIf(!database)("Indexed archival chat", () => {
  if (!database) return;
  const { db, pool } = database;
  const old = { broadcasterUserId: "channel", receivedAt: new Date("2020-05-01Z") };
  const history = async () => (await pool.query("select to_jsonb(m)::text as data from chat_history m order by twitch_message_id")).rows;
  beforeEach(async () => {
    await pool.query(`truncate twitch_users,raw_irc_records cascade;
      insert into twitch_users(twitch_user_id,login) values ('channel','channel'), ('a','a'), ('b','b');
      update chat_archive_control set enabled=true,scheduled=true`);
  });
  afterEach(async () => { await pool.query("update chat_archive_control set enabled=false,scheduled=false"); });
  afterAll(async () => { await pool.end(); });

  it("reverses tied, null and opaque records exactly across committed and interrupted batches", async () => {
    await pool.query(`insert into chat_messages (twitch_message_id,broadcaster_user_id,chatter_user_id,
      received_at,sent_at,raw_text,chatter_login,unrelayed_source)
      select encode_chat_message_id('opaque-'||n),encode_external_key('channel'),encode_external_key('a'),
        '2020-05-01 10:11:12.123456Z', '2020-05-01 10:11:12.012345Z',case when n%2=0 then 'Terve 😀' end,
        'before',case when n%3=0 then true end from generate_series(1,270)n`);
    await db.insert(chatMessages).values({ ...old, twitchMessageId: "00112233-4455-6677-8899-aabbccddeeff",
      replyParentMessageId: "upper-Ä", sharedChatSourceChannelId: "0004", badges: { vip: "1" }, emotes: { raw: "1:2" } });
    const before = await history();
    const tx = await pool.connect();
    try {
      await tx.query("begin");
      expect((await tx.query("select pack_chat_history(260) n")).rows[0].n).toBe(260);
      expect(await history()).toEqual(before);
      await tx.query("rollback");
    } finally { tx.release(); }
    expect((await pool.query("select pack_chat_history(260,true) n")).rows[0].n).toBe(260);
    expect(await history()).toEqual(before);
    expect((await pool.query("select pack_chat_history(260) n")).rows[0].n).toBe(11);
    expect((await pool.query("select pack_chat_history(260) n")).rows[0].n).toBe(0);
    expect(await history()).toEqual(before);
    await expect(pool.query("select unpack_chat_history(1)")).rejects.toThrow("Disable");
    await pool.query("update chat_archive_control set enabled=false,scheduled=false");
    while ((await pool.query("select unpack_chat_history(1) n")).rows[0].n) expect(await history()).toEqual(before);
    expect(await history()).toEqual(before);
    expect((await pool.query("select count(*)::int n from chat_archive_entries")).rows[0].n).toBe(0);
  });

  it("keeps live evidence until wire expiry, excludes non-chat sources and preserves attribution", async () => {
    const wire = (await pool.query(`insert into raw_irc_records(raw_line,parsed_command,processing_status,received_at)
      values('@id=a :a PRIVMSG #channel :Hi','','processed','2020-01-01') returning id`)).rows[0].id;
    await db.insert(chatMessages).values([
      { ...old, twitchMessageId: "wire", rawText: "Hi", rawIrcMessageId: wire },
      { ...old, twitchMessageId: "unknown", source: "other" },
      { broadcasterUserId: "channel", twitchMessageId: "live" }
    ]);
    await expect(pool.query("select pack_chat_history(0)")).rejects.toThrow("Invalid");
    expect((await pool.query("select pack_chat_history(100) n")).rows[0].n).toBe(0);
    await pool.query("select expire_chat_wire_batch('2021-01-01',10)");
    expect((await pool.query("select pack_chat_history(100) n")).rows[0].n).toBe(1);
    expect(await db.select().from(chatHistory)).toEqual(expect.arrayContaining([
      expect.objectContaining({ twitchMessageId: "wire", unrelayedSource: true, rawIrcMessageId: null, rawText: "Hi" })
    ]));
    expect((await pool.query("select count(*)::int n from chat_message_records")).rows[0].n).toBe(2);
  });

  it("separates a manual canary from the periodic worker", async () => {
    await db.insert(chatMessages).values({ ...old, twitchMessageId: "canary" });
    await pool.query("update chat_archive_control set scheduled=false");
    expect((await pool.query("select pack_chat_history(10,true) n")).rows[0].n).toBe(0);
    expect((await pool.query("select pack_chat_history(10) n")).rows[0].n).toBe(1);
    await pool.query("update chat_archive_control set enabled=false");
    await expect(pool.query("select pack_chat_history(10)")).rejects.toThrow("disabled");
  });

  it("serializes publication against redelivery, and admits late observations", async () => {
    const value = { ...old, twitchMessageId: "key", rawText: "one" };
    await db.insert(chatMessages).values(value);
    const tx = await pool.connect();
    try {
      await tx.query("begin");
      await tx.query("select pack_chat_history(10)");
      const raced = db.insert(chatMessages).values(value).onConflictDoNothing().returning().execute();
      await tx.query("commit");
      expect(await raced).toEqual([]);
    } finally { tx.release(); }
    await db.insert(chatMessages).values({ ...old, twitchMessageId: "late" });
    expect((await db.select().from(chatHistory)).map(r => r.twitchMessageId).sort()).toEqual(["key","late"]);
    const writer = await pool.connect();
    try {
      await writer.query("begin");
      await writer.query("lock chat_message_records in row exclusive mode");
      expect((await pool.query("select pack_chat_history(10,true) n")).rows[0].n).toBe(0);
    } finally { await writer.query("rollback"); writer.release(); }
  });

  it("removes multiple slots by ID or login atomically without deleting unrelated content", async () => {
    await db.insert(chatMessages).values([
      { ...old, twitchMessageId: "a", chatterUserId: "a", chatterLogin: "former", rawText: "sensitive", badges: { vip: "1" } },
      { ...old, twitchMessageId: "login", chatterLogin: "a", rawText: "login-only", emotes: { raw: "2:4" } },
      { ...old, twitchMessageId: "b", chatterUserId: "b", chatterLogin: "b", rawText: "keep" }
    ]);
    await pool.query("select pack_chat_history(10)");
    const before = await history();
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select redact_archived_chat(encode_external_key('a'),'a')");
      await client.query("rollback");
    } finally { client.release(); }
    expect(await history()).toEqual(before);
    await pool.query("select redact_archived_chat(encode_external_key('a'),'a')");
    const rows = await db.select().from(chatHistory);
    expect(rows.filter(r => r.chatterUserId == null)).toHaveLength(2);
    for (const r of rows.filter(r => r.twitchMessageId !== "b")) {
      expect(r).toMatchObject({ rawText: null, chatterLogin: null, badges: {}, emotes: {} });
    }
    expect(rows.find(r => r.twitchMessageId === "b")).toMatchObject({ rawText: "keep", chatterUserId: "b" });
  });
});
