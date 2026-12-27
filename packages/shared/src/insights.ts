/** One hour of a typical week in Finnish time. Index 0 is Monday 00:00. */
export type WeekHour = {
  /** Average viewers at that hour, summed over the channels that are live. */
  viewers: number;
  /** Average number of channels live at the same time. */
  channels: number;
};

/** A few hours of the week. `lift` compares channels with their own usual audience: 0.1 is 10% more. */
export type StreamSlot = { weekday: number; hour: number; lift: number; viewers: number; channels: number };

export type CategoryRef = { id: string; name: string };

export type ChannelRef = { login: string; displayName: string | null; profileImageUrl: string | null };

export type RankedChannel = ChannelRef & {
  viewerCountAvg: number;
  liveHours: number;
  hoursWatched: number;
  category: CategoryRef | null;
};

export type RisingChannel = RankedChannel & { previousViewerCountAvg: number };

export type RankedCategory = CategoryRef & {
  /** Average viewers over the whole period, including hours when nobody streamed it. */
  viewers: number;
  hoursWatched: number;
  channelCount: number;
};

export type InsightDay = { day: string; viewers: number; channelCount: number; hoursWatched: number };

export type InsightPeriod = {
  fromDay: string;
  toDay: string;
  totals: { viewers: number; hoursWatched: number; liveHours: number; channelCount: number };
  daily: InsightDay[];
  week: WeekHour[];
  bestSlots: StreamSlot[];
  topChannels: RankedChannel[];
};

export type SceneInsights = InsightPeriod & {
  risingChannels: RisingChannel[];
  topCategories: RankedCategory[];
};

export type CategoryInsights = CategoryRef & { insights: InsightPeriod | null };

export type RelatedChannel = ChannelRef & {
  shared: number;
  /** Part of this channel's chat that also appears in the related channel, 0 to 1. */
  share: number;
  category: CategoryRef | null;
};

export type TopChatter = ChannelRef & { value: number };

export type ChannelInsights = {
  rank: { position: number; channelCount: number } | null;
  /** Average viewers and hours streamed for each hour of the week. */
  week: { viewers: number | null; hours: number }[];
  bestSlots: { weekday: number; hour: number; lift: number; viewers: number; streams: number }[];
  /** Good hours for the channel's main game, or for all streams, that the channel has not used. */
  untriedSlots: { basis: CategoryRef | null; slots: StreamSlot[] };
  audience: RelatedChannel[];
  chatters: {
    byMessages: TopChatter[];
    /** Seconds in the chat room. This is presence, not proof of watching. */
    byTime: TopChatter[];
  } | null;
};
