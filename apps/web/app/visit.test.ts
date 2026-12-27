import { afterEach, describe, expect, it, vi } from "vitest";
import { observePage } from "./visit-browser";
import { publicPage } from "./visit-data";
import { preference, setPreference } from "./visit-preference";
import { POST } from "./visit/route";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("public page categories", () => {
  it.each([
    ["/", "/"], ["/channels", "/channels"], ["/communities", "/communities"],
    ["/channels/Example_2", "/channels/:login"], ["/live", "/live"],
    ["/games", "/games"], ["/games/509658", "/games/:id"], ["/analytics", "/analytics"], ["/streams/12345", "/streams/:id"],
    ["/streams/456/events", "/streams/:id/events"]
  ])("normalizes %s", (path, expected) => {
    expect(publicPage(path)).toBe(expected);
  });

  it.each(["/me", "/privacy", "/internal/messages", "/chatters/bob", "/streams/123/chat",
    "/streams/123/data", "/channels/abc%2Fdata", "/channels?q=name", "/streams/not-an-id", "/games/chess", "/channels/bob/streams", "/unknown"])(
    "ignores %s", path => expect(publicPage(path)).toBeUndefined()
  );
});

describe("browser privacy", () => {
  it("uses only a local refusal and respects browser signals even after opting back in", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    });
    expect(preference()).toBe("on");
    expect(storage.size).toBe(0);
    setPreference(false);
    expect(preference()).toBe("off");
    setPreference(true);
    expect(preference()).toBe("on");
    expect(storage.size).toBe(0);
    vi.stubGlobal("navigator", { doNotTrack: "1" });
    expect(preference()).toBe("browser");
    vi.stubGlobal("navigator", { globalPrivacyControl: true });
    expect(preference()).toBe("browser");
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("localStorage", { getItem() { throw new Error("blocked"); } });
    expect(preference()).toBe("unavailable");
  });
});

const origin = "https://twitchtracker.koodattu.dev";
function request(data: unknown, extra: Record<string, string> = {}, suffix = "") {
  const body = JSON.stringify(data);
  return new Request(origin + "/visit" + suffix, {
    method: "POST", body,
    headers: {
      host: "twitchtracker.koodattu.dev", origin, "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)), "user-agent": "test browser",
      "x-forwarded-for": "192.0.2.1", ...extra
    }
  });
}

it("waits for visibility, strips URL details, counts once and stops on withdrawal", () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("document", doc);
  vi.stubGlobal("location", new URL(origin + "/channels/test?q=private#details"));
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("fetch", send);
  vi.stubEnv("NODE_ENV", "production");
  const page = observePage("/channels/test");
  expect(send).not.toHaveBeenCalled();
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(send).toHaveBeenCalledExactlyOnceWith("/visit", expect.objectContaining({
    body: '{"path":"/channels/:login"}', credentials: "omit", referrerPolicy: "no-referrer"
  }));
  page?.report("FCP", 156);
  page?.report("FCP", 156);
  expect(send).toHaveBeenCalledTimes(2);
  vi.stubGlobal("localStorage", { getItem: () => "1" });
  page?.report("CLS", 0.1);
  page?.stop();
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(send).toHaveBeenCalledTimes(2);
});

describe("visit delivery", () => {
  it("rebuilds pageviews and performance without identifiers or untrusted headers", async () => {
    vi.stubEnv("WEBSITE_ANALYTICS", "on");
    const upstream = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", upstream);
    const page = { path: "/channels/:login" };
    const response = await POST(request(page, {
      cookie: "session=private", authorization: "private", referer: origin + "/channels/bob?q=secret", "x-real-ip": "192.0.2.55"
    }));
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const base = { hostname: "twitchtracker.koodattu.dev", site_id: "1333d017b10a", pathname: "/channels/:login" };
    const [url, options] = upstream.mock.calls[0]!;
    expect(url).toBe("https://analytics.koodattu.dev/api/track");
    expect(options.headers).toEqual({ "Content-Type": "application/json", "X-Real-IP": "192.0.2.1", "User-Agent": "test browser" });
    expect(options.redirect).toBe("error");
    expect(JSON.parse(String(options.body))).toEqual({ ...base, type: "pageview" });
    await POST(request({ ...page, metric: "CLS", value: 0 }));
    await POST(request({ ...page, metric: "LCP", value: 121.7 }));
    expect(JSON.parse(String(upstream.mock.calls[1]![1].body))).toEqual({ ...base, type: "performance", cls: 0 });
    expect(JSON.parse(String(upstream.mock.calls[2]![1].body))).toEqual({ ...base, type: "performance", lcp: 122 });
  });

  it("blocks previews, disabled collection, privacy requests and unexpected data before delivery", async () => {
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    const page = { path: "/" };
    vi.stubEnv("WEBSITE_ANALYTICS", "off");
    expect((await POST(request(page))).status).toBe(403);
    vi.stubEnv("WEBSITE_ANALYTICS", "on");
    expect((await POST(request(page, { host: "localhost" }))).status).toBe(403);
    expect((await POST(request(page, { origin: "https://other.invalid" }))).status).toBe(403);
    expect((await POST(request(page, { "sec-gpc": "1" }))).status).toBe(204);
    expect((await POST(request(page, { dnt: "1" }))).status).toBe(204);
    expect((await POST(request(page, {}, "?q=private"))).status).toBe(400);
    expect((await POST(request(page, { "x-forwarded-for": "192.0.2.1, 192.0.2.2" }))).status).toBe(400);
    expect((await POST(request("x".repeat(300)))).status).toBe(413);
    for (const data of [null, { path: "/channels/bob" }, { path: "/me" }, { ...page, user_id: "bob" },
      { ...page, metric: "LCP", value: -1 }, { ...page, metric: "CLS", value: "private" },
      { ...page, metric: "other", value: 5 }]) {
      expect((await POST(request(data))).status).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("isolates collector failure without retrying", async () => {
    vi.stubEnv("WEBSITE_ANALYTICS", "on");
    const upstream = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", upstream);
    expect((await POST(request({ path: "/" }))).status).toBe(502);
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
