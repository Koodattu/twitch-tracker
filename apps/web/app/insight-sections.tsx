import type { InsightPeriod } from "@twitch-tracker/shared";
import { SlotList } from "./slot-list";
import { WeekHeatmap } from "./week-heatmap";

/** Heatmap and recommended hours for the whole scene or one game. */
export function WhenToStream({ insights, label }: { insights: InsightPeriod; label: string }) {
  return <div className="when-grid">
    <WeekHeatmap label={label} slots={insights.bestSlots} measures={[
      { label: "Viewers", unit: "viewers", values: insights.week.map(({ viewers }) => viewers) },
      { label: "Channels", unit: "channels live", values: insights.week.map(({ channels }) => Math.round(channels)) }
    ]} />
    <div className="when-slots">
      <h3>Best times</h3>
      {insights.bestSlots.length === 0 ? <p className="muted">Too few channels stream this to recommend a time.</p> : <>
        <p className="muted">When channels get more viewers than their own average.</p>
        <SlotList slots={insights.bestSlots} viewersLabel="watching" />
      </>}
    </div>
  </div>;
}
