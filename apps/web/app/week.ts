import { finnishLocalTime, slotHours, type WeekHour } from "@twitch-tracker/shared";

export const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

const hourLabel = (hour: number) => `${String(hour % 24).padStart(2, "0")}:00`;

/** For example "Sunday 21:00 to 00:00". */
export function formatSlot({ weekday, hour }: { weekday: number; hour: number }) {
  return `${weekdays[weekday]} ${hourLabel(hour)} to ${hourLabel(hour + slotHours)}`;
}

export function formatWeekHour(index: number) {
  return `${weekdays[Math.floor(index / 24)]} ${hourLabel(index % 24)}`;
}

/** 0.119 becomes "12%". Changes are always worded as more or fewer, never with a sign. */
export const formatShare = (value: number) => `${Math.round(Math.abs(value) * 100)}%`;

/** Position in a Monday-first Finnish week, 0 to 167. */
export function currentWeekHour(now: Date) {
  const local = finnishLocalTime(now);
  return (new Date(`${local.slice(0, 10)}T00:00:00Z`).getUTCDay() + 6) % 7 * 24 + Number(local.slice(11, 13));
}

/** Compares the live audience with the same hour of a typical week. */
export function describeNow(viewers: number | null, week: WeekHour[], now: Date) {
  const usual = week[currentWeekHour(now)]?.viewers;
  if (viewers == null || usual == null || usual < 1) return null;
  const change = viewers / usual - 1;
  const when = `a ${weekdays[Math.floor(currentWeekHour(now) / 24)]} at ${hourLabel(currentWeekHour(now) % 24)}`;
  return Math.abs(change) < 0.05 ? `About as many viewers as usual for ${when}`
    : `${formatShare(change)} ${change > 0 ? "more" : "fewer"} viewers than usual for ${when}`;
}
