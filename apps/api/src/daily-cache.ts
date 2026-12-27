import { finnishDay } from "@twitch-tracker/shared";

const retryDelayMs = 5 * 60_000;
// Give the last streams of a day time to be recorded before summarizing it.
const settleMs = 60 * 60_000;

/**
 * Keeps one expensive result per Finnish day. Finished days do not change, so
 * the previous result is served while the next one loads.
 */
export function createDailyCache<T>(name: string, load: (today: string) => Promise<T>) {
  let current: { day: string; value: T } | null = null;
  let loading: Promise<void> | null = null;
  let retryAt = 0;

  /** Returns null when there is no result yet and none arrives within the wait. */
  return async (waitMs = 5_000): Promise<T | null> => {
    const today = finnishDay(new Date(Date.now() - settleMs));
    if (current?.day !== today && loading == null && Date.now() >= retryAt) {
      loading = load(today).then((value) => { current = { day: today, value }; }, (error: unknown) => {
        retryAt = Date.now() + retryDelayMs;
        console.error(JSON.stringify({ level: "error", message: "daily statistics failed", name, errorType: error instanceof Error ? error.name : typeof error }));
      }).finally(() => { loading = null; });
    }
    if (current == null && loading != null) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([loading, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
    }
    return current?.value ?? null;
  };
}
