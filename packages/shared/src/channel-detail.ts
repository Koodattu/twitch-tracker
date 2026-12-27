import type { StreamBucket, StreamObservation } from "./stream-detail.js";

export type ChannelProfile = {
  twitchUserId: string;
  login: string | null;
  displayName: string | null;
  description: string | null;
  profileImageUrl: string | null;
};

export type ChannelSession = {
  twitchStreamId: string;
  latestTitle: string | null;
  latestCategoryName: string | null;
  latestCategoryId: string | null;
  startedAt: string;
  endedAt: string | null;
  lastSeenLiveAt: string;
  viewerCountAvg: number | null;
  viewerCountMax: number | null;
};

/** One Finnish calendar day. */
export type ChannelDay = {
  day: string;
  streamCount: number;
  liveSeconds: number;
  viewerCountMax: number | null;
  viewerCountAvg: number | null;
  messageCount: number;
};

export type ChannelOverview = {
  fromDay: string;
  toDay: string;
  asOf: string;
  daily: ChannelDay[];
  totals: {
    streamCount: number;
    liveSeconds: number;
    viewerCountMax: number | null;
    viewerCountAvg: number | null;
    messageCount: number;
  } | null;
  liveSession: ChannelSession | null;
  recentSessions: ChannelSession[];
  topCategories: ChannelCategory[];
  categoryCount: number;
  categorySeconds: number;
  viewerSeconds: number;
  observationGapSeconds: number;
};

export type ChannelCategory = {
  id: string;
  name: string;
  liveSeconds: number;
  viewerCountAvg: number | null;
};

export type ChannelSuggestion = {
  login: string;
  displayName: string | null;
  profileImageUrl: string | null;
  isLive: boolean;
};

export type ChannelObservation = StreamObservation & { twitchStreamId: string };
export type ChannelBucket = StreamBucket & { twitchStreamId: string };
export type ChannelDirectoryEntry = {
  twitchUserId: string;
  login: string;
  displayName: string | null;
  profileImageUrl: string | null;
  latestStreamId: string;
  latestTitle: string | null;
  latestCategoryId: string | null;
  latestCategoryName: string | null;
  startedAt: string;
  endedAt: string | null;
  lastSeenLiveAt: string;
};
