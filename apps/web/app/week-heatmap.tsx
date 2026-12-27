"use client";

import { useState } from "react";
import { slotHours } from "@twitch-tracker/shared";
import { formatCount } from "./format";
import { formatWeekHour, weekdays } from "./week";

export type HeatmapMeasure = { label: string; unit: string; values: (number | null)[] };

/** One cell per hour of the week. Outlined blocks are the recommended hours. */
export function WeekHeatmap({ label, measures, slots = [] }: { label: string; measures: HeatmapMeasure[]; slots?: { weekday: number; hour: number }[] }) {
  const [measureIndex, setMeasureIndex] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const measure = measures[measureIndex] ?? measures[0]!;
  const maximum = Math.max(1, ...measure.values.map((value) => value ?? 0));
  const peak = measure.values.reduce<number>((best, value, index) => (value ?? -1) > (measure.values[best] ?? -1) ? index : best, 0);
  const shown = selected ?? peak;
  const value = measure.values[shown];
  const outlined = new Map(slots.flatMap(({ weekday, hour }) => Array.from({ length: slotHours }, (_, offset) =>
    [(weekday * 24 + hour + offset) % 168, offset === 0 ? "start" : offset === slotHours - 1 ? "end" : "middle"] as const)));
  const cellAt = (target: EventTarget) => {
    const index = target instanceof Element ? target.closest<HTMLElement>("[data-hour]")?.dataset.hour : undefined;
    setSelected(index == null ? null : Number(index));
  };

  return <figure className="heatmap">
    <div className="heatmap-head">
      <p className="chart-readout"><strong>{selected == null ? `Peak: ${formatWeekHour(shown)}` : formatWeekHour(shown)}</strong>
        <span>{value == null ? "Not streamed" : `${formatCount(value)} ${measure.unit}`}</span></p>
      {measures.length < 2 ? null : <div className="segmented" role="group" aria-label="Show">
        {measures.map((item, index) => <button type="button" key={item.label} aria-pressed={index === measureIndex} onClick={() => setMeasureIndex(index)}>{item.label}</button>)}
      </div>}
    </div>
    <table className="heatmap-grid" onPointerOver={(event) => { if (event.pointerType === "mouse") cellAt(event.target); }}
      onPointerLeave={(event) => { if (event.pointerType === "mouse") setSelected(null); }} onClick={(event) => cellAt(event.target)}>
      <caption className="sr-only">{label}, {measure.unit} by weekday and hour in Finnish time</caption>
      <thead><tr><td />{Array.from({ length: 24 }, (_, hour) => <th scope="col" key={hour} data-label={hour % 3 === 0}><span>{String(hour).padStart(2, "0")}</span></th>)}</tr></thead>
      <tbody>{weekdays.map((name, day) => <tr key={name}>
        <th scope="row"><abbr title={name}>{name.slice(0, 3)}</abbr></th>
        {measure.values.slice(day * 24, day * 24 + 24).map((cell, hour) => {
          const index = day * 24 + hour;
          // The square root keeps quiet hours apart when one event is far larger than the rest.
          return <td key={hour} data-hour={index} data-empty={cell == null} data-slot={outlined.get(index)} data-selected={selected === index}
            style={{ "--level": cell == null ? 0 : Math.sqrt(cell / maximum) } as React.CSSProperties}><span className="sr-only">{cell == null ? "None" : formatCount(cell)}</span></td>;
        })}
      </tr>)}</tbody>
    </table>
    <figcaption className="heatmap-key" aria-hidden="true">
      <span>0<i />{formatCount(maximum)} {measure.unit}</span>{slots.length === 0 ? null : <span><b />Best times</span>}
    </figcaption>
  </figure>;
}
