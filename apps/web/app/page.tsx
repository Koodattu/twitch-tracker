import type { LiveStreamSummary, RecentStreamSummary } from "@twitch-tracker/shared";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getApiData, getDetailPageNumber, getPublicApiInit } from "./api-client";
import { formatCount, formatDateTime, formatDuration, formatRelativeTime, getSizedThumbnailUrl } from "./format";
import { Avatar, EmptyState, StatusPill } from "./ui";
import { StreamThumbnail } from "./stream-thumbnail";
import { RetryButton } from "./retry-button";
import { isRecentObservation, recentObservationMinutes, summarizeLiveObservations, rankLiveStreams } from "./stream-status";
import { ChannelSearch } from "./channel-search";

export const metadata: Metadata = { title: "Live streams" };

export default async function HomePage({ searchParams }: { searchParams: Promise<{ sort?: string | string[]; page?: string | string[]; q?: string | string[] }> }) {
  const search = await searchParams;
  const query = typeof search.q === "string" ? search.q.trim().slice(0, 100) : "";
  if (query !== "") redirect(`/channels?${new URLSearchParams({ q: query })}`);
  // A revalidated fetch can serve arbitrarily old data on the first visit after idle.
  const apiInit = { ...await getPublicApiInit(), cache: "no-store" as const };
  const [streamResponse, recentResponse] = await Promise.all([
    getApiData<LiveStreamSummary[]>("/api/streams/live", apiInit),
    getApiData<RecentStreamSummary[]>("/api/streams/recent?limit=6&status=ended&finnish=true", apiInit)
  ]);
  const streams = streamResponse ?? [];
  const recentStreams = recentResponse ?? [];
  const streamsAvailable = streamResponse != null;
  const now = new Date();
  const order = search.sort === "newest" || search.sort === "chat" ? search.sort : "viewers";
  const ordered = rankLiveStreams(streams, now, order);
  const pageSize = 100;
  const totalPages = Math.max(1, Math.ceil(ordered.length / pageSize));
  const page = Math.min(totalPages, getDetailPageNumber(typeof search.page === "string" ? search.page : undefined));
  const pageOffset = (page - 1) * pageSize;
  const rankedStreams = ordered.slice(pageOffset, pageOffset + pageSize);
  const pageHref = (target: number) => `/?sort=${order}&page=${target}#live-ranking`;
  const summary = summarizeLiveObservations(streams, now);
  const topAudience = order === "viewers" ? ordered[0]?.viewerCount : null;

  return (
    <>
      <section className="live-page-header" aria-label="Live streams and channel search">
        <div className="page-title">
          <h1>Finnish Twitch</h1>
          <p>Live in the last {recentObservationMinutes} minutes</p>
        </div>
        {streamsAvailable ? <dl className="live-header-stats" aria-label="Live stream summary">
          <div><dt>Recently live</dt><dd>{formatCount(summary.recentCount)}</dd></div>
          <div><dt>Chat assigned</dt><dd>{formatCount(summary.chatTrackedCount)}</dd></div>
          <div><dt>Observed viewers</dt><dd>{formatCount(summary.viewerCount)}
            {summary.viewerSampleCount < summary.recentCount ? <span className="live-sample-count">{summary.viewerSampleCount} of {summary.recentCount} sampled</span> : null}</dd>
          </div>
        </dl> : <StatusPill tone="danger">Live data unavailable</StatusPill>}
        <ChannelSearch />
      </section>

      <div className="broadcasts">
        <section className="panel" id="live-ranking" aria-label="Live Finnish streams">
          <div className="panel-header">
            <nav className="ranking-controls" aria-label="Live stream order">
              {(["viewers", "newest", "chat"] as const).map(key =>
                <Link key={key} href={key === "viewers" ? "/" : `/?sort=${key}`} prefetch={false} aria-current={order === key ? "page" : undefined}>
                  {{ viewers: "Most viewers", newest: "Newest", chat: "Chat assigned" }[key]}
                </Link>)}
            </nav>
            <a className="recent-jump text-link" href="#recent-streams">Recently ended</a>
          </div>
          {streamResponse == null ? (
            <EmptyState title="Live data is unavailable" description="Try loading the streams again." action={<RetryButton />} />
          ) : rankedStreams.length === 0 ? (
            <EmptyState title={order === "chat" ? "No recent streams with chat assigned" : "No live streams listed"}
              description="Browse channels to find past streams." action={<Link className="button button-secondary" href="/channels">Browse channels</Link>} />
          ) : <ol className="broadcast-list" start={pageOffset + 1}>
            {rankedStreams.map((stream, index) => {
              const name = stream.broadcasterDisplayName ?? stream.broadcasterLogin ?? stream.broadcasterId;
              const href = `/streams/${encodeURIComponent(stream.streamId)}`;
              const recent = isRecentObservation(stream.lastSeenLiveAt, now);
              const fresh = stream.viewerCount != null && recent && isRecentObservation(stream.viewerObservedAt, now);
              const image = index < 4 && recent ? getSizedThumbnailUrl(stream.thumbnailUrl, 256, 144) : null;
              return <li key={stream.streamId}>
                <span className="broadcast-rank">{pageOffset + index + 1}</span>
                {image == null ? <Avatar name={name} src={stream.broadcasterProfileImageUrl} /> :
                  <a className="stream-preview" href={href} aria-label={`Open ${name} stream`}><StreamThumbnail src={image} priority={index === 0} /></a>}
                <div className="broadcast-copy">
                  <div className="broadcast-name">
                    {stream.broadcasterLogin == null ? <strong>{name}</strong> :
                      <a href={`/channels/${encodeURIComponent(stream.broadcasterLogin)}`}>{name}</a>}
                    <span>{stream.categoryName ?? "Category unavailable"}</span>
                  </div>
                  <a className="broadcast-title" href={href}>{stream.title ?? "Untitled stream"}</a>
                  <details>
                    <summary>{recent ? `Started ${formatRelativeTime(stream.startedAt, now)}` : "Live status unconfirmed"} · {chatCoverage(stream, recent)}</summary>
                    {formatFinnishMatchReason(stream.finnishMatchReason)} · Started {formatDateTime(stream.startedAt)} · Last seen live {formatDateTime(stream.lastSeenLiveAt)}
                    {stream.broadcasterLogin == null ? null : ` · @${stream.broadcasterLogin}`}
                  </details>
                </div>
                <div className="broadcast-audience" data-fresh={fresh}>
                  <strong>{formatCount(stream.viewerCount)}</strong>
                  <span>{stream.viewerCount == null ? "No sample" : fresh ? "viewers" : "old sample"}</span>
                  {stream.viewerObservedAt == null ? null : <time dateTime={stream.viewerObservedAt}>{formatRelativeTime(stream.viewerObservedAt, now)}</time>}
                  {fresh && stream.viewerCount != null && topAudience != null && topAudience > 0 ? <span className="audience-bar" aria-hidden="true">
                    <i style={{ width: `${100 * stream.viewerCount / topAudience}%` }} />
                  </span> : null}
                </div>
              </li>;
            })}
          </ol>}
          {totalPages > 1 ? (
            <nav className="pagination" aria-label="Live ranking pages">
              <span>Page {page} of {totalPages} · {formatCount(ordered.length)} sessions</span>
              <div className="pagination-actions">
                {page > 1 ? <Link className="button button-secondary button-compact" href={pageHref(page - 1)} prefetch={false}>Previous</Link> : null}
                {page < totalPages ? <Link className="button button-secondary button-compact" href={pageHref(page + 1)} prefetch={false}>Next</Link> : null}
              </div>
            </nav>
          ) : null}
        </section>

        <section className="panel" id="recent-streams">
          <div className="panel-header">
            <div className="panel-heading">
              <h2>Recently ended</h2>
            </div>
          </div>
          {recentResponse == null ? (
            <EmptyState title="Recent sessions are unavailable" description="Historical stream sessions could not be loaded right now." action={<RetryButton />} />
          ) : recentStreams.length === 0 ? (
            <EmptyState title="No ended sessions yet" description="Completed stream sessions will appear here once they have been observed." />
          ) : (
            <div className="recent-stream-list">
              {recentStreams.map((stream) => <RecentStreamCard key={stream.streamId} stream={stream} now={now} />)}
            </div>
          )}
        </section>
      </div>
      <p className="data-note">Live status and viewer totals use observations from the last {recentObservationMinutes} minutes. Chat assignment does not guarantee complete capture.</p>
    </>
  );
}

function RecentStreamCard({ stream, now }: { stream: RecentStreamSummary; now: Date }) {
  const identity = stream.broadcasterDisplayName ?? stream.broadcasterLogin ?? stream.broadcasterId;
  const durationEnd = stream.endedAt == null ? now : new Date(stream.endedAt);
  const durationSeconds = Math.max(0, Math.floor((durationEnd.getTime() - new Date(stream.startedAt).getTime()) / 1000));

  return (
    <article className="recent-stream-card">
      <Link className="recent-stream-preview" prefetch={false} href={`/streams/${encodeURIComponent(stream.streamId)}`} aria-label={`Open ${identity} stream session`}>
        <StreamThumbnail src={getSizedThumbnailUrl(stream.thumbnailUrl)} />
      </Link>
      <div className="recent-stream-copy">
        <div className="recent-stream-channel">
          <div className="cell-stack">
            {stream.broadcasterLogin == null ? <strong>{identity}</strong> : <Link prefetch={false} href={`/channels/${encodeURIComponent(stream.broadcasterLogin)}`}><strong>{identity}</strong></Link>}
            <span>{stream.endedAt == null ? "Live now" : `Ended ${formatRelativeTime(stream.endedAt, now)}`}</span>
          </div>
        </div>
        <Link className="recent-stream-title" prefetch={false} href={`/streams/${encodeURIComponent(stream.streamId)}`}>{stream.title ?? "Untitled stream"}</Link>
        <div className="recent-stream-meta"><span>{stream.categoryName ?? "Category unavailable"}</span><span className="number-cell">{formatDuration(durationSeconds)}</span></div>
      </div>
    </article>
  );
}

const formatFinnishMatchReason = (reason: LiveStreamSummary["finnishMatchReason"]) => {
  if (reason === "tag") {
    return "Finnish tag";
  }
  if (reason === "manual") {
    return "Manually included";
  }
  return "Finnish language";
};

function chatCoverage(stream: LiveStreamSummary, recent: boolean) {
  if (!recent) return "Chat unconfirmed";
  if (stream.chatAssignmentStatus == null) return "Chat not tracked";
  if (stream.chatAssignmentStatus === "joined") return "Chat assigned";
  return stream.chatAssignmentStatus === "leaving" ? "Tracking ending" : "Tracking starting";
}
