import { finnishLocalTime, parseFinnishTime } from "@twitch-tracker/shared";
import { readChannelReturn } from "../../channel-return";

export const streamSeries = ["viewers", "messagesPerMinute", "activeChatters"] as const;
export type StreamSeries = typeof streamSeries[number];
export type StreamView = { at?: string | undefined; series: StreamSeries[]; returnTo?: string | undefined };

export function readStreamView(search: Pick<URLSearchParams, "getAll">) {
  const times = search.getAll("at");
  const rawTime = times.length === 1 ? times[0] : undefined;
  const date = new Date(rawTime ?? "");
  const at = rawTime != null && Number.isFinite(date.getTime()) && date.toISOString() === rawTime ? rawTime : undefined;
  const values = search.getAll("series");
  const destinations = search.getAll("returnTo");
  const returnTo = readChannelReturn(destinations.length === 1 ? destinations[0] : undefined)?.href;
  const keys = values[0] === "none" ? [] : values[0]?.split(",");
  const validSeries = values.length === 1 && keys != null && new Set(keys).size === keys.length
    && keys.every((key) => streamSeries.includes(key as StreamSeries));
  return {
    at,
    returnTo,
    series: validSeries ? streamSeries.filter((key) => keys.includes(key)) : [...streamSeries],
    invalid: (times.length > 0 && at == null) || (values.length > 0 && !validSeries)
  };
}

export function streamViewQuery(view: StreamView) {
  const query = new URLSearchParams();
  if (view.at != null) query.set("at", view.at);
  if (view.returnTo != null) query.set("returnTo", view.returnTo);
  if (view.series.length !== streamSeries.length) query.set("series", view.series.join(",") || "none");
  return query;
}

export function streamViewParams(search: Record<string, string | string[] | undefined>) {
  return streamViewQuery(readStreamView({ getAll: (key) => {
    const value = search[key];
    return Array.isArray(value) ? value : value == null ? [] : [value];
  } }));
}

export function streamIntervalQuery(view: StreamView, time: string, minutes: number) {
  const query = streamViewQuery({ ...view, at: new Date(time).toISOString() });
  query.set("from", finnishLocalTime(new Date(time)));
  query.set("to", finnishLocalTime(new Date(Date.parse(time) + minutes * 60_000)));
  return query;
}

/** Reads the from and to filters, written in Finnish time. */
export function readTimeRange(search: Record<string, string | string[] | undefined>) {
  const filters = { from: typeof search.from === "string" ? search.from : "", to: typeof search.to === "string" ? search.to : "" };
  const query = new URLSearchParams();
  let invalid = Array.isArray(search.from) || Array.isArray(search.to);
  for (const key of ["from", "to"] as const) {
    const value = filters[key];
    if (value === "") continue;
    const date = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(value) ? parseFinnishTime(value) : null;
    if (date == null) invalid = true;
    else query.set(key, date.toISOString());
  }
  if (query.has("from") && query.has("to") && query.get("from")! >= query.get("to")!) invalid = true;
  return { filters, query, invalid };
}
