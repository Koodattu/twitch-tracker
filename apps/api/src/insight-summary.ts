import { addDays, finnishDay, finnishDayStart, finnishLocalTime, slotHours, type InsightDay, type StreamSlot, type WeekHour } from "@twitch-tracker/shared";

/** One clock hour of one channel in one category. `live` is the part of the hour it was live. */
export type StreamHour = { channel: string; category: string | null; hour: number; viewers: number; live: number };

export type ChannelFigures = { id: string; viewerCountAvg: number; previousViewerCountAvg: number | null; recentViewerCountAvg: number | null; liveHours: number; hoursWatched: number; category: string | null };

const weekLength = 168;
// Below these, a comparison says more about single streams than about the hour.
const minimumOwnHours = 8;
const minimumOwnViewers = 3;
const minimumSlotChannels = 8;
const slotCount = 5;

/** Monday 00:00 is 0. Offsets change only on the hour, so a clock hour is one local hour. */
export function weekHour(epochSeconds: number) {
  const local = finnishLocalTime(new Date(epochSeconds * 1000));
  const weekday = (new Date(`${local.slice(0, 10)}T00:00:00Z`).getUTCDay() + 6) % 7;
  return weekday * 24 + Number(local.slice(11, 13));
}

export const median = (values: number[]) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** Picks the best blocks of hours, keeping them apart so they are real alternatives. */
export function pickSlots<T extends { weekday: number; hour: number; lift: number }>(candidates: T[], count: number) {
  const picked: T[] = [];
  for (const slot of [...candidates].sort((a, b) => b.lift - a.lift)) {
    if (picked.length === count || slot.lift <= 0) break;
    const start = slot.weekday * 24 + slot.hour;
    const overlaps = picked.some((other) => {
      const distance = Math.abs(start - other.weekday * 24 - other.hour);
      return Math.min(distance, weekLength - distance) < slotHours;
    });
    if (!overlaps) picked.push(slot);
  }
  return picked;
}

export const slotIndexes = (start: number) => Array.from({ length: slotHours }, (_, offset) => (start + offset) % weekLength);

export function createCalendar(fromDay: string, toDay: string) {
  const days: { day: string; hours: number }[] = [];
  const dayByHour = new Map<number, string>();
  const slotByHour = new Map<number, number>();
  for (let day = fromDay; day <= toDay; day = addDays(day, 1)) {
    const start = finnishDayStart(day).getTime() / 1000, end = finnishDayStart(addDays(day, 1)).getTime() / 1000;
    days.push({ day, hours: (end - start) / 3600 });
    for (let hour = start; hour < end; hour += 3600) {
      dayByHour.set(hour, day);
      slotByHour.set(hour, weekHour(hour));
    }
  }
  return { days, dayByHour, slotByHour };
}
export type InsightCalendar = ReturnType<typeof createCalendar>;

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

/**
 * Totals, daily figures and a typical week for any selection of stream hours.
 * `combineWeeks` turns the same hour of each week into one figure. The median hides one-off
 * events, but also anything streamed in under half of the weeks, so it only suits large selections.
 */
export function summarizeHours(rows: StreamHour[], calendar: InsightCalendar, combineWeeks: (values: number[]) => number | null = mean) {
  const daily = new Map(calendar.days.map(({ day }) => [day, { viewers: 0, channels: new Set<string>() }]));
  const channels = new Map<string, { live: number; watched: number }>();
  const clock = new Map([...calendar.slotByHour.keys()].map((hour) => [hour, { viewers: 0, live: 0 }]));
  let hoursWatched = 0, liveHours = 0;
  for (const row of rows) {
    const slot = calendar.slotByHour.get(row.hour);
    if (slot == null) continue;
    const watched = row.viewers * row.live;
    const day = daily.get(calendar.dayByHour.get(row.hour)!)!;
    day.viewers += watched;
    day.channels.add(row.channel);
    const total = clock.get(row.hour)!;
    total.viewers += watched;
    total.live += row.live;
    const channel = channels.get(row.channel) ?? { live: 0, watched: 0 };
    channel.live += row.live;
    channel.watched += watched;
    channels.set(row.channel, channel);
    hoursWatched += watched;
    liveHours += row.live;
  }

  // Comparing a channel with itself keeps one large broadcast from deciding which hour looks best.
  const ratios = Array.from({ length: weekLength }, () => [] as { channel: string; ratio: number }[]);
  for (const row of rows) {
    const slot = calendar.slotByHour.get(row.hour);
    const own = channels.get(row.channel);
    if (slot == null || own == null || own.live < minimumOwnHours || own.watched / own.live < minimumOwnViewers) continue;
    ratios[slot]!.push({ channel: row.channel, ratio: row.viewers / (own.watched / own.live) });
  }
  const usual = median(ratios.flatMap((slot) => slot.map(({ ratio }) => ratio)));
  const week = Array.from({ length: weekLength }, () => ({ viewers: [] as number[], live: [] as number[] }));
  for (const [hour, { viewers, live }] of clock) {
    const slot = week[calendar.slotByHour.get(hour)!]!;
    slot.viewers.push(viewers);
    slot.live.push(live);
  }
  const hours: WeekHour[] = week.map(({ viewers, live }) => ({
    viewers: Math.round(combineWeeks(viewers) || 0), channels: Math.round((combineWeeks(live) || 0) * 10) / 10
  }));
  // A few overnight channels can beat their own average while hardly anyone is watching.
  const averageViewers = hours.reduce((sum, hour) => sum + hour.viewers, 0) / weekLength;
  const typical = ratios.map((slot) => median(slot.map(({ ratio }) => ratio)) ?? 0);
  const slots: StreamSlot[] = usual == null || usual === 0 ? [] : hours.flatMap((_, start) => {
    const indexes = slotIndexes(start);
    const block = indexes.flatMap((index) => ratios[index]!);
    if (new Set(block.map(({ channel }) => channel)).size < minimumSlotChannels) return [];
    // Averaging the hours, instead of pooling them, keeps a weak first hour from hiding behind two strong ones.
    const blockRatio = indexes.reduce((sum, index) => sum + typical[index]! * ratios[index]!.length, 0) / block.length;
    const average = (key: keyof WeekHour) => indexes.reduce((sum, index) => sum + hours[index]![key], 0) / slotHours;
    if (average("viewers") < averageViewers) return [];
    return [{ weekday: Math.floor(start / 24), hour: start % 24, lift: blockRatio / usual - 1,
      viewers: Math.round(average("viewers")), channels: Math.round(average("channels")) }];
  });
  const periodHours = calendar.days.reduce((sum, day) => sum + day.hours, 0);
  const days: InsightDay[] = calendar.days.map(({ day, hours: length }) => {
    const record = daily.get(day)!;
    return { day, viewers: Math.round(record.viewers / length), channelCount: record.channels.size, hoursWatched: Math.round(record.viewers) };
  });
  return {
    totals: { viewers: Math.round(hoursWatched / periodHours), hoursWatched: Math.round(hoursWatched), liveHours: Math.round(liveHours), channelCount: channels.size },
    daily: days, week: hours, bestSlots: pickSlots(slots, slotCount)
  };
}

/** Every channel in the selection, most watched first. The later half of the period is "recent". */
export function rankChannels(rows: StreamHour[], calendar: InsightCalendar): ChannelFigures[] {
  const recentFrom = finnishDayStart(calendar.days[calendar.days.length >> 1]!.day).getTime() / 1000;
  const channels = new Map<string, { live: number; watched: number; recentLive: number; recentWatched: number; categories: Map<string, number> }>();
  for (const row of rows) {
    const channel = channels.get(row.channel) ?? { live: 0, watched: 0, recentLive: 0, recentWatched: 0, categories: new Map<string, number>() };
    channel.live += row.live;
    channel.watched += row.viewers * row.live;
    if (row.hour >= recentFrom) {
      channel.recentLive += row.live;
      channel.recentWatched += row.viewers * row.live;
    }
    if (row.category != null) channel.categories.set(row.category, (channel.categories.get(row.category) ?? 0) + row.live);
    channels.set(row.channel, channel);
  }
  const average = (watched: number, live: number) => live < minimumOwnHours ? null : Math.round(watched / live);
  return [...channels].map(([id, channel]) => ({
    id, viewerCountAvg: channel.live === 0 ? 0 : Math.round(channel.watched / channel.live),
    recentViewerCountAvg: average(channel.recentWatched, channel.recentLive),
    previousViewerCountAvg: average(channel.watched - channel.recentWatched, channel.live - channel.recentLive),
    liveHours: Math.round(channel.live * 10) / 10, hoursWatched: Math.round(channel.watched),
    category: [...channel.categories].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null
  })).sort((a, b) => b.hoursWatched - a.hoursWatched || a.id.localeCompare(b.id));
}

/** Channels whose audience grew most between the two halves of the period. */
export function risingChannels(channels: ChannelFigures[]) {
  return channels.filter((channel) => (channel.previousViewerCountAvg ?? 0) >= 5 && (channel.recentViewerCountAvg ?? 0) >= 20
    && channel.recentViewerCountAvg! > channel.previousViewerCountAvg!)
    .sort((a, b) => b.recentViewerCountAvg! / b.previousViewerCountAvg! - a.recentViewerCountAvg! / a.previousViewerCountAvg! || a.id.localeCompare(b.id));
}

/** One channel's own week: what it averages at each hour, and its strongest blocks. */
export function summarizeOwnWeek(rows: { hour: number; viewers: number }[]) {
  const week = Array.from({ length: weekLength }, () => ({ viewers: 0, hours: 0, days: new Set<string>() }));
  for (const row of rows) {
    const slot = week[weekHour(row.hour)]!;
    slot.viewers += row.viewers;
    slot.hours++;
    slot.days.add(finnishDay(new Date(row.hour * 1000)));
  }
  const usual = rows.length === 0 ? 0 : rows.reduce((sum, row) => sum + row.viewers, 0) / rows.length;
  const blocks = week.map((_, start) => {
    const parts = slotIndexes(start).map((index) => week[index]!);
    const hours = parts.reduce((sum, part) => sum + part.hours, 0);
    const viewers = hours === 0 ? 0 : parts.reduce((sum, part) => sum + part.viewers, 0) / hours;
    const days = parts.map((part) => part.days.size);
    // A block counts as streamed only when every hour of it was.
    return { weekday: Math.floor(start / 24), hour: start % 24, viewers: Math.round(viewers), streams: Math.min(...days), tried: Math.max(...days) > 1, lift: usual === 0 ? 0 : viewers / usual - 1 };
  });
  return {
    week: week.map((slot) => ({ viewers: slot.hours === 0 ? null : Math.round(slot.viewers / slot.hours), hours: slot.hours })),
    blocks,
    bestSlots: pickSlots(blocks.filter((block) => block.streams > 1), 3).map(({ weekday, hour, lift, viewers, streams }) => ({ weekday, hour, lift, viewers, streams }))
  };
}
