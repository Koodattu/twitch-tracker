import { describe, expect, it } from "vitest";
import { addDays, finnishDay, finnishDayStart, finnishLocalTime, parseFinnishTime } from "./index.js";

describe("Finnish time", () => {
  it("assigns late evening UTC to the next Finnish day in both seasons", () => {
    expect(finnishDay(new Date("2026-12-26T21:59:59.999Z"))).toBe("2026-12-26");
    expect(finnishDay(new Date("2026-12-26T22:00:00Z"))).toBe("2026-12-27");
    expect(finnishDay(new Date("2026-07-01T20:59:59Z"))).toBe("2026-07-01");
    expect(finnishDay(new Date("2026-07-01T21:00:00Z"))).toBe("2026-07-02");
  });

  it("starts days at Finnish midnight, including the days when clocks change", () => {
    const length = (day: string) => (finnishDayStart(addDays(day, 1)).getTime() - finnishDayStart(day).getTime()) / 3_600_000;
    expect(finnishDayStart("2026-12-26").toISOString()).toBe("2026-12-25T22:00:00.000Z");
    expect(finnishDayStart("2026-07-01").toISOString()).toBe("2026-06-30T21:00:00.000Z");
    expect([length("2026-03-28"), length("2026-03-29"), length("2026-10-25"), length("2026-10-26")]).toEqual([24, 23, 25, 24]);
  });

  it("reads Finnish clock times, taking the first of a repeated hour and refusing a skipped one", () => {
    expect(parseFinnishTime("2026-12-26T21:05")?.toISOString()).toBe("2026-12-26T19:05:00.000Z");
    expect(parseFinnishTime("2026-10-25T03:30")?.toISOString()).toBe("2026-10-25T00:30:00.000Z");
    expect(parseFinnishTime("2026-03-29T03:30")).toBeNull();
    expect(parseFinnishTime("2026-02-31T12:00")).toBeNull();
    expect(parseFinnishTime("nonsense")).toBeNull();
  });

  it("round-trips an instant with milliseconds", () => {
    const date = new Date("2026-12-26T19:05:01.234Z");
    expect(finnishLocalTime(date)).toBe("2026-12-26T21:05:01.234");
    expect(parseFinnishTime(finnishLocalTime(date))).toEqual(date);
  });
});
