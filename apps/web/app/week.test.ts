import { expect, it } from "vitest";
import { currentWeekHour, describeNow, formatSlot, formatWeekHour } from "./week";

const week = Array.from({ length: 168 }, () => ({ viewers: 1_000, channels: 10 }));

it("names blocks of the week, including those that end at or after midnight", () => {
  expect(formatSlot({ weekday: 6, hour: 21 })).toBe("Sunday 21:00 to 00:00");
  expect(formatSlot({ weekday: 0, hour: 23 })).toBe("Monday 23:00 to 02:00");
  expect(formatWeekHour(25)).toBe("Tuesday 01:00");
});

it("finds the current hour in Finnish time", () => {
  // 22:30 UTC on Sunday is already Monday in Finland.
  expect(currentWeekHour(new Date("2026-12-27T22:30:00Z"))).toBe(0);
  expect(currentWeekHour(new Date("2026-07-05T20:30:00Z"))).toBe(6 * 24 + 23);
});

it("compares the live audience with the same hour of a typical week", () => {
  const now = new Date("2026-12-27T13:00:00Z");
  expect(describeNow(1_500, week, now)).toBe("50% more viewers than usual for a Sunday at 15:00");
  expect(describeNow(800, week, now)).toBe("20% fewer viewers than usual for a Sunday at 15:00");
  expect(describeNow(1_020, week, now)).toBe("About as many viewers as usual for a Sunday at 15:00");
  expect(describeNow(null, week, now)).toBeNull();
  expect(describeNow(5, [], now)).toBeNull();
});
