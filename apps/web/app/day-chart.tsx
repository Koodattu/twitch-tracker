"use client";

import { useState } from "react";
import type { InsightDay } from "@twitch-tracker/shared";
import { formatCount, formatDay } from "./format";

const measures = [
  { key: "viewers", label: "Viewers", unit: "viewers on average" },
  { key: "channelCount", label: "Channels", unit: "channels live" }
] as const;

export function DayChart({ days, label }: { days: InsightDay[]; label: string }) {
  const [measureIndex, setMeasureIndex] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const measure = measures[measureIndex]!;
  const maximum = Math.max(1, ...days.map((day) => day[measure.key]));
  const shown = days[selected ?? days.length - 1];
  if (shown == null) return null;
  return <figure className="day-chart">
    <div className="heatmap-head">
      <p className="chart-readout"><strong>{formatDay(shown.day)}</strong><span>{formatCount(shown[measure.key])} {measure.unit}</span></p>
      <div className="segmented" role="group" aria-label="Show">{measures.map((item, index) =>
        <button type="button" key={item.key} aria-pressed={index === measureIndex} onClick={() => setMeasureIndex(index)}>{item.label}</button>)}</div>
    </div>
    <ol className="day-bars" aria-label={`${label}, ${measure.unit} by day`} onPointerLeave={(event) => { if (event.pointerType === "mouse") setSelected(null); }}>
      {days.map((day, index) => {
        const weekend = [0, 6].includes(new Date(day.day).getUTCDay());
        return <li key={day.day} data-weekend={weekend} data-selected={selected === index} onPointerEnter={() => setSelected(index)} onClick={() => setSelected(index)}>
          <i style={{ height: `${Math.max(1, day[measure.key] / maximum * 100)}%` }} data-measure={measure.key} />
          <span className="sr-only">{formatDay(day.day)}: {formatCount(day[measure.key])}</span>
        </li>;
      })}
    </ol>
    <figcaption aria-hidden="true"><span>{formatDay(days[0]!.day)}</span><span>Weekends shaded</span><span>{formatDay(days.at(-1)!.day)}</span></figcaption>
  </figure>;
}
