import { formatCount } from "./format";
import { formatShare, formatSlot } from "./week";

type Slot = { weekday: number; hour: number; lift: number; viewers: number; channels?: number; streams?: number };

/** Recommended hours. The lift compares channels with their own usual audience. */
export function SlotList({ slots, viewersLabel }: { slots: Slot[]; viewersLabel: string }) {
  return <ol className="slot-list">{slots.map((slot) => <li key={`${slot.weekday}-${slot.hour}`}>
    <strong>{formatSlot(slot)}</strong>
    <span className="slot-lift">{formatShare(slot.lift)} more viewers than usual</span>
    <small>{formatCount(slot.viewers)} {viewersLabel}{slot.channels == null ? "" : `, ${formatCount(slot.channels)} channels live`}</small>
  </li>)}</ol>;
}
