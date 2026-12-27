export type * from "./stream-detail.js";
export type * from "./channel-detail.js";
export type * from "./community-map.js";
export type * from "./insights.js";

export const communityMapRecipe = "finnish-presence-v5";
export const channelPeriodDays = [7, 30, 90] as const;
export type ChannelPeriodDays = typeof channelPeriodDays[number];
// Statistics cover whole weeks, so every weekday counts equally.
export const insightDays = 28;
export const channelSlotDays = 90;
export const slotHours = 3;
// Known Finnish-tagged channels are scanned every 15 minutes by default.
// Two scan intervals allow for a missed observation without claiming an ending.
export const recentObservationMinutes = 30;
export const earliestChannelPeriodEnd = "2011-01-01";

/** Whole Finnish dates; the preceding year supports periods ending in early 2011. */
export function isChannelDay(value: unknown, today = finnishDay()): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && value >= "2010-10-04" && value <= today
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
export const communityMapThresholds = { channelPeople: 5, sharedPeople: 5 } as const;
export const communityNodeRadius = (people: number) => Math.min(17, 3 + Math.sqrt(people) * 0.6);

export const appModes = ["local", "private_mvp", "production"] as const;

export type AppMode = (typeof appModes)[number];

export type ApiEnvelope<T> = {
  data: T;
};

export type ApiErrorEnvelope = {
  error: {
    code: string;
    message: string;
  };
};

export type LiveStreamSummary = {
  streamId: string;
  broadcasterId: string;
  broadcasterLogin: string | null;
  broadcasterDisplayName: string | null;
  broadcasterProfileImageUrl: string | null;
  title: string | null;
  categoryId: string | null;
  categoryName: string | null;
  language: string | null;
  finnishMatchReason: "language" | "tag" | "manual";
  viewerCount: number | null;
  viewerObservedAt: string | null;
  thumbnailUrl: string | null;
  startedAt: string;
  firstSeenAt: string;
  lastSeenLiveAt: string;
  chatAssignmentStatus: "desired" | "joining" | "joined" | "leaving" | null;
  isChatTracked: boolean;
};

export type RecentStreamSummary = {
  streamId: string;
  broadcasterId: string;
  broadcasterLogin: string | null;
  broadcasterDisplayName: string | null;
  broadcasterProfileImageUrl: string | null;
  title: string | null;
  categoryId: string | null;
  categoryName: string | null;
  finnishMatchReason: "language" | "tag" | "manual";
  startedAt: string;
  endedAt: string | null;
  thumbnailUrl: string | null;
};

export function getSizedThumbnailUrl(value: string | null | undefined, width = 640, height = 360) {
  if (value == null || value === "") {
    return null;
  }

  return value
    .replaceAll("%{width}", String(width)).replaceAll("%{height}", String(height))
    .replaceAll("{width}", String(width)).replaceAll("{height}", String(height));
}

export type ChannelSummary = {
  twitchUserId: string;
  login: string | null;
  displayName: string | null;
  profileImageUrl: string | null;
  hasBeenSeenFinnish: boolean;
  isManuallyPinned: boolean;
  isKnownModerator: boolean;
  trackingPriority: number;
};

export type InternalIngestionStatus = {
  mode: AppMode;
  workerHeartbeats: Array<{
    workerName: string;
    loopName: string;
    status: string;
    lastHeartbeatAt: string;
  }>;
  activeAssignments: number;
  recentRuns: Array<{
    jobType: string;
    status: string;
    startedAt: string;
    finishedAt: string | null;
  }>;
  eventSubSubscriptions: Array<{
    status: string;
    desired: boolean;
    count: number;
  }>;
};

export const finnishTimeZone = "Europe/Helsinki";

// The Swedish locale writes dates as YYYY-MM-DD.
const localFormatter = new Intl.DateTimeFormat("sv-SE", {
  timeZone: finnishTimeZone, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3
});

/** Finnish wall-clock time such as 2026-12-26T21:05:00.000. */
export function finnishLocalTime(date: Date) {
  return localFormatter.format(date).replace(" ", "T").replace(",", ".");
}

/** The Finnish calendar day of an instant, such as 2026-12-26. */
export function finnishDay(date = new Date()) {
  return finnishLocalTime(date).slice(0, 10);
}

export function addDays(day: string, days: number) {
  return new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * The instant of a Finnish wall-clock time such as 2026-12-26T21:05, or null for
 * times that do not exist, such as the hour the clocks skip in spring. A time
 * that occurs twice in autumn means the first occurrence.
 */
export function parseFinnishTime(local: string) {
  const time = Date.parse(`${local}Z`);
  if (!Number.isFinite(time)) return null;
  // Finland is two hours ahead of UTC in winter and three in summer.
  for (const offset of [3, 2]) {
    const date = new Date(time - offset * 3_600_000);
    if (finnishLocalTime(date).startsWith(local)) return date;
  }
  return null;
}

/** The first instant of a Finnish calendar day. Clocks never change at midnight. */
export function finnishDayStart(day: string) {
  return parseFinnishTime(`${day}T00:00:00`)!;
}
