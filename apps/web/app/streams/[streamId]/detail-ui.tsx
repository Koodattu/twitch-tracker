import type { StreamEvent } from "@twitch-tracker/shared";
import { formatCount, formatDateTime, formatEventType } from "../../format";
import { EmptyState, StatusPill } from "../../ui";

export { DetailPagination, DetailUnavailable } from "../../detail-ui";

export function EventTimeline({ events }: { events: StreamEvent[] }) {
  if (events.length === 0) return <EmptyState title="No channel events" description="No retained channel events are linked to this stream." />;
  return <ol className="stream-event-list">{events.map((event) => <li key={event.id}>
    <time dateTime={event.occurredAt}>{formatDateTime(event.occurredAt)}</time>
    <strong>{formatEventType(event.eventType)}</strong>
    {event.actor == null ? null : <span className="stream-event-actor">{event.actor}</span>}
    {event.viewerCount == null ? null : <StatusPill tone="accent">{formatCount(event.viewerCount)} viewers</StatusPill>}
  </li>)}</ol>;
}
