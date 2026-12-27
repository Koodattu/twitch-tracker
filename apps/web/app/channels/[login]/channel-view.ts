import { addDays, channelPeriodDays, earliestChannelPeriodEnd, isChannelDay, type ChannelPeriodDays } from "@twitch-tracker/shared";

export type ChannelView = { days: ChannelPeriodDays; end: string | undefined; measure: "viewers" | "messages"; day: string | undefined;
  /** Day that the stream history is limited to. Unlike the chart's day, it can be outside the period. */
  streams: string | undefined;
};
export type ChannelSearch = Record<string, string | string[] | undefined>;

export function channelSearchParams(search: Pick<URLSearchParams, "keys" | "getAll">): ChannelSearch {
  return Object.fromEntries([...new Set(search.keys())].map((key) => {
    const values = search.getAll(key);
    return [key, values.length === 1 ? values[0] : values];
  }));
}

export function readChannelView(search: ChannelSearch, today: string): ChannelView & { invalid: boolean } {
  const validDays = typeof search.days === "string" && channelPeriodDays.includes(Number(search.days) as ChannelPeriodDays);
  const days = validDays ? Number(search.days) as ChannelPeriodDays : 30;
  const end = isChannelDay(search.end, today) && search.end >= earliestChannelPeriodEnd ? search.end : undefined;
  const toDay = end ?? today;
  const fromDay = addDays(toDay, 1 - days);
  const day = isChannelDay(search.day, today) && search.day >= fromDay && search.day <= toDay ? search.day : undefined;
  return {
    days, end, day, streams: isChannelDay(search.streams, today) ? search.streams : undefined, measure: search.measure === "messages" ? "messages" : "viewers",
    invalid: (search.days != null && !validDays) || (search.end != null && end == null)
      || (search.day != null && day == null) || (search.streams != null && !isChannelDay(search.streams, today)) || (search.measure != null && search.measure !== "viewers" && search.measure !== "messages")
  };
}

export function channelViewQuery(view: ChannelView) {
  const query = new URLSearchParams();
  if (view.days !== 30) query.set("days", String(view.days));
  if (view.end != null) query.set("end", view.end);
  if (view.measure !== "viewers") query.set("measure", view.measure);
  if (view.day != null) query.set("day", view.day);
  if (view.streams != null) query.set("streams", view.streams);
  return query.toString();
}
