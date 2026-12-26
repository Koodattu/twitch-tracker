import type { LiveStreamSummary } from "@twitch-tracker/shared";

// Known Finnish-tagged channels are scanned every 15 minutes by default.
// Two scan intervals allow for a missed observation without claiming an ending.
export const recentObservationMinutes = 30;

export function isRecentObservation(value: string | null | undefined, now: Date) {
  if (value == null) return false;
  const age = now.getTime() - Date.parse(value);
  return Number.isFinite(age) && age >= -60_000 && age <= recentObservationMinutes * 60_000;
}

export function getStreamStatus(stream: { endedAt?: string | null; lastSeenLiveAt?: string | null }, now: Date) {
  if (stream.endedAt != null) return "ended";
  return isRecentObservation(stream.lastSeenLiveAt, now) ? "recent" : "unconfirmed";
}

export function summarizeLiveObservations(streams: LiveStreamSummary[], now: Date) {
  const recent = streams.filter((stream) => isRecentObservation(stream.lastSeenLiveAt, now));
  const withViewers = recent.filter((stream) => stream.viewerCount != null && isRecentObservation(stream.viewerObservedAt, now));
  return {
    recentCount: recent.length,
    unconfirmedCount: streams.length - recent.length,
    viewerSampleCount: withViewers.length,
    viewerCount: withViewers.length === 0 ? null : withViewers.reduce((sum, stream) => sum + stream.viewerCount!, 0)
  };
}

/** Categories of recently seen streams, largest known audience first. */
export function summarizeLiveCategories(streams: LiveStreamSummary[], now: Date) {
  const categories = new Map<string, { name: string; streamCount: number; viewerCount: number | null }>();
  for (const stream of streams) {
    if (stream.categoryName == null || !isRecentObservation(stream.lastSeenLiveAt, now)) continue;
    const category = categories.get(stream.categoryName) ?? { name: stream.categoryName, streamCount: 0, viewerCount: null };
    category.streamCount += 1;
    if (stream.viewerCount != null && isRecentObservation(stream.viewerObservedAt, now)) {
      category.viewerCount = (category.viewerCount ?? 0) + stream.viewerCount;
    }
    categories.set(category.name, category);
  }
  return [...categories.values()].sort((a, b) => (b.viewerCount ?? -1) - (a.viewerCount ?? -1) || b.streamCount - a.streamCount);
}

export function rankLiveStreams(streams: LiveStreamSummary[], now: Date, order: "viewers" | "newest") {
  // Preserve API tie order. Old audience samples must not outrank a fresh zero.
  const tier = (stream: LiveStreamSummary) => {
    if (!isRecentObservation(stream.lastSeenLiveAt, now)) return 2;
    return order === "newest" || (stream.viewerCount != null && isRecentObservation(stream.viewerObservedAt, now)) ? 0 : 1;
  };
  return [...streams].sort((a, b) => tier(a) - tier(b)
    || (order === "newest" ? Date.parse(b.startedAt) - Date.parse(a.startedAt) : 0));
}
