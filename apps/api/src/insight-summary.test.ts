import { describe, expect, it } from "vitest";
import { createCalendar, median, pickSlots, rankChannels, risingChannels, summarizeHours, summarizeOwnWeek, weekHour, type StreamHour } from "./insight-summary.js";

const at = (iso: string) => Date.parse(iso) / 1000;
// Monday 30 November to Sunday 27 December 2026, all in winter time.
const calendar = createCalendar("2026-11-30", "2026-12-27");
const hour = (day: string, localHour: number) => at(`${day}T00:00:00+02:00`) + localHour * 3600;

describe("week hours", () => {
  it("uses Finnish weekdays and hours in winter and summer", () => {
    expect(weekHour(at("2026-12-27T22:00:00Z"))).toBe(0);
    expect(weekHour(at("2026-12-27T21:00:00Z"))).toBe(6 * 24 + 23);
    expect(weekHour(at("2026-07-05T21:00:00Z"))).toBe(0);
  });

  it("counts each weekday hour four times, except the hours that a clock change skips or repeats", () => {
    const count = (period: typeof calendar, slot: number) => [...period.slotByHour.values()].filter((value) => value === slot).length;
    expect([0, 50, 167].map((slot) => count(calendar, slot))).toEqual([4, 4, 4]);
    const autumn = createCalendar("2026-10-05", "2026-11-01");
    expect(autumn.days.find(({ day }) => day === "2026-10-25")!.hours).toBe(25);
    expect(count(autumn, 6 * 24 + 3)).toBe(5);
  });
});

describe("period summary", () => {
  it("averages viewers over the weeks and weights part of an hour", () => {
    const summary = summarizeHours([
      { channel: "a", category: "1", hour: hour("2026-11-30", 20), viewers: 100, live: 1 },
      { channel: "b", category: "1", hour: hour("2026-11-30", 20), viewers: 40, live: 0.5 },
      { channel: "a", category: "1", hour: hour("2026-12-07", 20), viewers: 200, live: 1 },
      { channel: "a", category: "1", hour: hour("2026-12-28", 20), viewers: 9_000, live: 1 }
    ], calendar);
    expect(summary.week[20]).toEqual({ viewers: 80, channels: 0.6 });
    expect(summary.totals).toEqual({ viewers: 0, hoursWatched: 320, liveHours: 3, channelCount: 2 });
    expect(summary.daily[0]).toEqual({ day: "2026-11-30", viewers: 5, channelCount: 2, hoursWatched: 120 });
    expect(summary.daily).toHaveLength(28);
    expect(summary.bestSlots).toEqual([]);
  });

  it("can leave a one-off event out of the typical week", () => {
    const rows = [["2026-11-30", 100], ["2026-12-07", 120], ["2026-12-14", 9_000], ["2026-12-21", 80]].map(([day, viewers]) =>
      ({ channel: "a", category: null, hour: hour(String(day), 20), viewers: Number(viewers), live: 1 }));
    expect(summarizeHours(rows, calendar).week[20]!.viewers).toBe(2_325);
    expect(summarizeHours(rows, calendar, median).week[20]!.viewers).toBe(110);
  });

  it("recommends hours where channels beat their own average, not where one big channel is live", () => {
    const rows: StreamHour[] = [];
    for (let channel = 0; channel < 10; channel++) {
      for (const day of ["2026-11-30", "2026-12-07", "2026-12-14"]) {
        for (let h = 12; h < 24; h++) {
          rows.push({ channel: `c${channel}`, category: null, hour: hour(day, h), viewers: h >= 21 ? 30 : 20, live: 1 });
        }
      }
    }
    for (let h = 12; h < 15; h++) rows.push({ channel: "event", category: null, hour: hour("2026-11-30", h), viewers: 5_000, live: 1 });
    const { bestSlots, week } = summarizeHours(rows, calendar);
    expect(week[12]!.viewers).toBeGreaterThan(week[22]!.viewers);
    expect(bestSlots[0]).toMatchObject({ weekday: 0, hour: 21, lift: 0.5 });
  });

  it("does not recommend hours when few people are watching", () => {
    const rows: StreamHour[] = [];
    for (let channel = 0; channel < 10; channel++) {
      for (let h = 0; h < 24; h++) for (const day of ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"]) {
        rows.push({ channel: `c${channel}`, category: null, hour: hour(day, h), viewers: 20, live: 1 });
      }
    }
    // The same channels do better at night, but only a tenth of the time.
    const night = rows.filter((row) => (weekHour(row.hour) % 24) < 3);
    for (const row of night) Object.assign(row, { viewers: 40, live: 0.1 });
    expect(summarizeHours(rows, calendar).bestSlots.filter((slot) => slot.hour < 2)).toEqual([]);
  });
});

it("keeps recommended blocks apart, also across the end of the week", () => {
  const picked = pickSlots([
    { weekday: 6, hour: 23, lift: 0.5 }, { weekday: 0, hour: 0, lift: 0.4 }, { weekday: 0, hour: 2, lift: 0.3 }, { weekday: 2, hour: 5, lift: -0.1 }
  ], 3);
  expect(picked.map(({ weekday, hour: start }) => [weekday, start])).toEqual([[6, 23], [0, 2]]);
});

it("ranks channels by hours watched and finds growth between the halves of the period", () => {
  const rows = (channel: string, day: string, viewers: number, category: string): StreamHour[] =>
    Array.from({ length: 10 }, (_, index) => ({ channel, category, hour: hour(day, index + 10), viewers, live: 1 }));
  const ranked = rankChannels([...rows("steady", "2026-12-01", 50, "1"), ...rows("steady", "2026-12-20", 50, "2"), ...rows("steady", "2026-12-21", 50, "2"),
    ...rows("rising", "2026-12-01", 20, "1"), ...rows("rising", "2026-12-20", 60, "1"), ...rows("new", "2026-12-20", 60, "1")], calendar);
  expect(ranked.map(({ id, hoursWatched, category }) => [id, hoursWatched, category])).toEqual([["steady", 1500, "2"], ["rising", 800, "1"], ["new", 600, "1"]]);
  expect(risingChannels(ranked).map(({ id }) => id)).toEqual(["rising"]);
});

it("needs two streams before calling an hour a channel's best", () => {
  const evening = (day: string, viewers: number) => [20, 21, 22].map((h) => ({ hour: hour(day, h), viewers }));
  const own = summarizeOwnWeek([...evening("2026-12-01", 100), ...evening("2026-12-08", 100), ...evening("2026-12-03", 400), ...evening("2026-12-05", 40), ...evening("2026-12-12", 40)]);
  expect(own.week[1 * 24 + 20]).toEqual({ viewers: 100, hours: 2 });
  expect(own.week[0]).toEqual({ viewers: null, hours: 0 });
  expect(own.bestSlots).toEqual([]);
  expect(own.blocks[3 * 24 + 20]!.streams).toBe(1);
  expect(summarizeOwnWeek([...evening("2026-12-01", 100), ...evening("2026-12-08", 100), ...evening("2026-12-05", 40)]).bestSlots[0])
    .toMatchObject({ weekday: 1, hour: 20, viewers: 100, streams: 2 });
});

it("takes the middle of an even number of values", () => {
  expect(median([4, 1, 3, 2])).toBe(2.5);
  expect(median([])).toBeNull();
});
