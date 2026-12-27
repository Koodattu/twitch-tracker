import { describe, expect, it } from "vitest";
import type { LiveStreamSummary } from "@twitch-tracker/shared";
import { getStreamStatus, isRecentObservation, rankLiveStreams, summarizeLiveCategories, summarizeLiveObservations } from "./stream-status";

const now = new Date("2026-10-06T12:00:00Z");
const recent = "2026-10-06T11:58:00Z";
const old = "2026-10-06T09:00:00Z";
const stream = (overrides: Partial<LiveStreamSummary> = {}): LiveStreamSummary => ({
  streamId: "test", broadcasterId: "channel", broadcasterLogin: "channel", broadcasterDisplayName: null,
  broadcasterProfileImageUrl: null, title: null, categoryId: null, categoryName: null, language: "fi", finnishMatchReason: "language",
  viewerCount: 100, viewerObservedAt: recent, thumbnailUrl: null, startedAt: old, firstSeenAt: old,
  lastSeenLiveAt: recent, chatAssignmentStatus: "joined", isChatTracked: true, ...overrides
});

describe("live observation meaning", () => {
  it("separates a confirmed ending from an old or missing live observation", () => {
    expect(getStreamStatus({ endedAt: recent, lastSeenLiveAt: recent }, now)).toBe("ended");
    expect(getStreamStatus({ endedAt: null, lastSeenLiveAt: recent }, now)).toBe("recent");
    expect(getStreamStatus({ endedAt: null, lastSeenLiveAt: old }, now)).toBe("unconfirmed");
    expect(getStreamStatus({}, now)).toBe("unconfirmed");
  });
  it("allows two known-channel scan intervals, but rejects invalid and future observations", () => {
    expect(isRecentObservation("2026-10-06T11:30:00Z", now)).toBe(true);
    expect(isRecentObservation("2026-10-06T11:29:59Z", now)).toBe(false);
    expect(isRecentObservation("2026-10-06T12:00:30Z", now)).toBe(true);
    expect(isRecentObservation("2026-10-06T12:02:00Z", now)).toBe(false);
    expect(isRecentObservation("invalid", now)).toBe(false);
  });
  it("counts only recent viewer samples and reports their denominator", () => {
    const result = summarizeLiveObservations([
      stream(), stream({ viewerCount: 200, lastSeenLiveAt: old, viewerObservedAt: old }),
      stream({ viewerCount: null, viewerObservedAt: null }),
      stream({ viewerCount: 0 }), stream({ viewerCount: 300, viewerObservedAt: old })
    ], now);
    expect(result).toEqual({ recentCount: 4, unconfirmedCount: 1, viewerSampleCount: 2, viewerCount: 100 });
  });
  it("preserves observed zero and never turns missing, stale or empty observations into zero viewers", () => {
    expect(summarizeLiveObservations([stream({ viewerCount: 0 })], now).viewerCount).toBe(0);
    for (const streams of [[], [stream({ viewerCount: null })], [stream({ lastSeenLiveAt: old })]]) {
      expect(summarizeLiveObservations(streams, now).viewerCount).toBeNull();
    }
  });
});

it("ranks fresh samples before stale counts and unconfirmed streams last", () => {
  const unknown = stream({ viewerCount: null, viewerObservedAt: null });
  const stale = stream({ viewerObservedAt: old, startedAt: recent });
  const zero = stream({ viewerCount: 0 });
  const unconfirmed = stream({ lastSeenLiveAt: old });
  const rows = [unconfirmed, stale, zero, unknown];
  expect(rankLiveStreams(rows, now, "viewers")).toEqual([zero, stale, unknown, unconfirmed]);
  expect(rankLiveStreams(rows, now, "newest")).toEqual([stale, zero, unknown, unconfirmed]);
});

it("totals categories from recent streams only and keeps missing viewer samples unknown", () => {
  const result = summarizeLiveCategories([
    stream({ categoryId: "1", categoryName: "Chess", viewerCount: 10 }), stream({ categoryName: "Chess", viewerCount: 5 }),
    stream({ categoryName: "Art", viewerCount: 40 }), stream({ categoryName: "Art", viewerCount: 900, viewerObservedAt: old }),
    stream({ categoryName: "Music", viewerCount: null, viewerObservedAt: null }), stream({ categoryName: "Zero", viewerCount: 0 }),
    stream({ categoryName: "Old", lastSeenLiveAt: old }), stream({ categoryName: null })
  ], now);
  expect(result).toEqual([
    { id: null, name: "Art", streamCount: 2, viewerCount: 40 }, { id: "1", name: "Chess", streamCount: 2, viewerCount: 15 },
    { id: null, name: "Zero", streamCount: 1, viewerCount: 0 }, { id: null, name: "Music", streamCount: 1, viewerCount: null }
  ]);
});
