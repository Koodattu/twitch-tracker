import type { WeekHour } from "@twitch-tracker/shared";
import { formatCount } from "./format";
import { currentWeekHour, formatWeekHour, weekdays } from "./week";

/** A typical week drawn as northern lights: every ray is one hour, and its height is the audience. */
export function WeekAurora({ week, now }: { week: WeekHour[]; now: Date }) {
  const maximum = Math.max(1, ...week.map(({ viewers }) => viewers));
  const peak = week.findIndex(({ viewers }) => viewers === maximum);
  const current = currentWeekHour(now);
  return <figure className="aurora">
    <svg viewBox="0 0 168 100" preserveAspectRatio="none" role="img" aria-label={`Average viewers for each hour of a typical week. The busiest hour is ${formatWeekHour(peak)} with ${formatCount(maximum)} viewers.`}>
      <defs>
        <linearGradient id="aurora-ray" x1="0" y1="1" x2="0" y2="0">
          <stop offset="0" stopColor="var(--aurora-green)" stopOpacity="0.95" />
          <stop offset="0.45" stopColor="var(--aurora-teal)" stopOpacity="0.7" />
          <stop offset="1" stopColor="var(--accent)" stopOpacity="0.12" />
        </linearGradient>
        <linearGradient id="aurora-now" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stopColor="#fff" /><stop offset="1" stopColor="#fff" stopOpacity="0.35" /></linearGradient>
      </defs>
      {week.map(({ viewers }, hour) => {
        const height = Math.max(1, viewers / maximum * 98);
        return <rect key={hour} x={hour + 0.12} y={100 - height} width={0.76} height={height} fill={`url(#${hour === current ? "aurora-now" : "aurora-ray"})`} />;
      })}
    </svg>
    <figcaption>{weekdays.map((name, day) => <span key={name} data-today={Math.floor(current / 24) === day}><abbr title={name}>{name.slice(0, 3)}</abbr></span>)}</figcaption>
  </figure>;
}
