import Link from "next/link";
import type { ReactNode } from "react";
import { recentObservationMinutes } from "@twitch-tracker/shared";
import { CategoryLink } from "../../category-art";
import { formatDateTime, formatDuration, formatRelativeTime } from "../../format";
import { Avatar, EmptyState } from "../../ui";
import { StreamStatusBadge } from "../../stream-status-badge";
import { getStreamStatus } from "../../stream-status";
import { RetryButton } from "../../retry-button";
import { getStreamSession } from "./stream-data";
import { StreamNavigation } from "./stream-navigation";
import { StreamReturnLink } from "./stream-return-link";

export default async function StreamLayout({ params, children }: { params: Promise<{ streamId: string }>; children: ReactNode }) {
  const { streamId } = await params;
  const stream = await getStreamSession(streamId);
  if (stream == null) return <section className="panel"><EmptyState title="This stream could not be loaded" action={<RetryButton />} /></section>;
  const name = stream.broadcasterDisplayName ?? stream.broadcasterLogin ?? "Unknown channel";
  const now = new Date();
  const status = getStreamStatus(stream, now);
  const duration = Math.max(0, (new Date(stream.endedAt ?? stream.lastSeenLiveAt).getTime() - new Date(stream.startedAt).getTime()) / 1000);
  return <>
    <section className="page-title page-title-wide stream-page-title">
      <div className="breadcrumbs"><StreamReturnLink login={stream.broadcasterLogin} name={name} /></div>
      <div className="page-heading-row">
        <div className="identity-heading"><Avatar name={name} src={stream.broadcasterProfileImageUrl} size="large" /><div>
          <div className="stream-identity">{stream.broadcasterLogin == null ? <strong>{name}</strong> : <Link href={`/channels/${encodeURIComponent(stream.broadcasterLogin)}`}>{name}</Link>}<StreamStatusBadge stream={stream} now={now} /></div>
          <h1>{stream.latestTitle ?? "Untitled stream"}</h1>
          <div className="stream-facts">
            <CategoryLink category={{ id: stream.latestCategoryId, name: stream.latestCategoryName }} />
            <span>{formatDateTime(stream.startedAt)}</span><span>{formatDuration(duration)}{stream.endedAt == null ? " so far" : ""}</span>
            {stream.endedAt == null ? <span>Seen live {formatRelativeTime(stream.lastSeenLiveAt, now)}</span> : null}
          </div>
        </div></div>
        <div className="page-actions">
          {stream.endedAt == null ? <RetryButton label="Refresh" pendingLabel="Refreshing…" /> : null}
          {stream.broadcasterLogin == null ? null : <a className="button button-secondary" href={`https://www.twitch.tv/${encodeURIComponent(stream.broadcasterLogin)}`} target="_blank" rel="noreferrer">Open on Twitch</a>}
        </div>
      </div>
      {status === "unconfirmed" ? <p className="data-note">Not seen live in the last {recentObservationMinutes} minutes. The stream may have ended.</p> : null}
    </section>
    <StreamNavigation streamId={streamId} canInspectRaw={stream.canInspectRaw} />
    {children}
  </>;
}
