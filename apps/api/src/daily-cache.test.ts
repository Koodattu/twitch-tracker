import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDailyCache } from "./daily-cache.js";

beforeEach(() => { vi.useFakeTimers({ now: new Date("2026-12-27T12:00:00Z") }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("loads once per Finnish day and serves the old result while the next one loads", async () => {
  let finish: (value: string) => void = () => {};
  const load = vi.fn((day: string) => day === "2026-12-27" ? Promise.resolve("first") : new Promise<string>((resolve) => { finish = resolve; }));
  const get = createDailyCache("test", load);
  expect(await get()).toBe("first");
  expect(await get()).toBe("first");
  expect(load).toHaveBeenCalledTimes(1);

  // Half past midnight still belongs to the previous day's statistics.
  vi.setSystemTime(new Date("2026-12-27T22:30:00Z"));
  await get();
  expect(load).toHaveBeenCalledTimes(1);
  vi.setSystemTime(new Date("2026-12-27T23:30:00Z"));
  expect(await get()).toBe("first");
  expect(load).toHaveBeenLastCalledWith("2026-12-28");
  finish("second");
  await vi.advanceTimersByTimeAsync(0);
  expect(await get()).toBe("second");
  expect(load).toHaveBeenCalledTimes(2);
});

it("gives up waiting without starting a second load", async () => {
  const load = vi.fn(() => new Promise<string>(() => {}));
  const get = createDailyCache("test", load);
  const first = get(1_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await first).toBeNull();
  const second = get(1_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await second).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
});

it("waits before retrying after a failure", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const load = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue("ready");
  const get = createDailyCache("test", load);
  expect(await get()).toBeNull();
  expect(await get()).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 5 * 60_000);
  expect(await get()).toBe("ready");
});
