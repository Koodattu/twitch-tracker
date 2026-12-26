import { recentObservationMinutes, type LiveStreamSummary, type RecentStreamSummary } from "@twitch-tracker/shared";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getApiData, getDetailPageNumber, getPublicApiInit } from "./api-client";
import { formatCount, formatDuration, formatRelativeTime, getSizedThumbnailUrl } from "./format";
import { Avatar, EmptyState } from "./ui";
import { StreamThumbnail } from "./stream-thumbnail";
import { RetryButton } from "./retry-button";
import { isRecentObservation, summarizeLiveCategories, summarizeLiveObservations, rankLiveStreams } from "./stream-status";

export const metadata: Metadata = { title: "Live streams" };

const pageSize = 100;
const sidebarCategories = 10;

type HomeView = { sort: "viewers" | "newest"; category: string };

function homeHref({ sort, category }: HomeView, page = 1) {
  const query = new URLSearchParams();
  if (sort !== "viewers") query.set("sort", sort);
  if (category !== "") query.set("category", category);
  if (page > 1) query.set("page", String(page));
  return query.size === 0 ? "/" : `/?${query}`;
}

export default async function HomePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const search = await searchParams;
  const query = typeof search.q === "string" ? search.q.trim().slice(0, 100) : "";
  if (query !== "") redirect(`/channels?${new URLSearchParams({ q: query })}`);
  // A revalidated fetch can serve arbitrarily old data on the first visit after idle.
  const apiInit = { ...await getPublicApiInit(), cache: "no-store" as const };
  const [streamResponse, recentStreams] = await Promise.all([
    getApiData<LiveStreamSummary[]>("/api/streams/live", apiInit),
    getApiData<RecentStreamSummary[]>("/api/streams/recent?limit=6&status=ended&finnish=true", apiInit)
  ]);
  const streams = streamResponse ?? [];
  const now = new Date();
  const view: HomeView = {
    sort: search.sort === "newest" ? "newest" : "viewers",
    category: typeof search.category === "string" ? search.category : ""
  };
  const summary = summarizeLiveObservations(streams, now);
  const categories = summarizeLiveCategories(streams, now);
  const ordered = rankLiveStreams(streams, now, view.sort)
    .filter(stream => view.category === "" || stream.categoryName === view.category);
  const totalPages = Math.max(1, Math.ceil(ordered.length / pageSize));
  const page = Math.min(totalPages, getDetailPageNumber(typeof search.page === "string" ? search.page : undefined));
  const pageOffset = (page - 1) * pageSize;
  const rankedStreams = ordered.slice(pageOffset, pageOffset + pageSize);

  return (
    <>
      <section className="page-bar" aria-label="Live now">
        <h1>Finnish Twitch</h1>
        {streamResponse == null ? null : <p className="live-totals">
          <span><strong>{formatCount(summary.recentCount)}</strong> live</span>
          <span><strong>{formatCount(summary.viewerCount)}</strong> viewers{summary.viewerSampleCount < summary.recentCount ? ` across ${formatCount(summary.viewerSampleCount)} streams` : ""}</span>
        </p>}
        <a className="recent-jump text-link" href="#recent-streams">Recently ended</a>
      </section>

      <div className="broadcasts">
        <section className="panel" aria-label="Live Finnish streams">
          <div className="live-toolbar">
            <nav className="segmented" aria-label="Live stream order">
              {(["viewers", "newest"] as const).map(sort =>
                <Link key={sort} href={homeHref({ ...view, sort })} prefetch={false} aria-current={view.sort === sort ? "page" : undefined}>
                  {sort === "viewers" ? "Most viewers" : "Newest"}
                </Link>)}
            </nav>
            {view.category === "" ? null : <Link className="filter-chip" href={homeHref({ ...view, category: "" })} prefetch={false}>
              <span>{view.category}</span><span aria-hidden="true">×</span><span className="sr-only">Show all categories</span>
            </Link>}
          </div>
          {streamResponse == null ? (
            <EmptyState title="Live data is unavailable" description="Try loading the streams again." action={<RetryButton />} />
          ) : rankedStreams.length === 0 ? (
            view.category === ""
              ? <EmptyState title="No live streams listed" description="Browse channels to find past streams." action={<Link className="button button-secondary" href="/channels">Browse channels</Link>} />
              : <EmptyState title={`Nobody is live in ${view.category}`} description="Channels that streamed it before are still in search."
                  action={<Link className="button button-secondary" href={`/channels?${new URLSearchParams({ q: view.category.slice(0, 100) })}`} prefetch={false}>Search channels</Link>} />
          ) : <>
            <div className="live-row live-columns" aria-hidden="true"><span>#</span><span /><span>Stream</span><span>Category</span><span>Live for</span><span>Viewers</span></div>
            <ol className="live-rows" start={pageOffset + 1}>
              {rankedStreams.map((stream, index) => <LiveRow key={stream.streamId} stream={stream} rank={pageOffset + index + 1} view={view} now={now} />)}
            </ol>
          </>}
          {totalPages > 1 ? (
            <nav className="pagination" aria-label="Live ranking pages">
              <span>{formatCount(pageOffset + 1)} to {formatCount(pageOffset + rankedStreams.length)} of {formatCount(ordered.length)}</span>
              <div className="pagination-actions">
                {page > 1 ? <Link className="button button-secondary" href={homeHref(view, page - 1)} prefetch={false}>Previous</Link> : null}
                {page < totalPages ? <Link className="button button-secondary" href={homeHref(view, page + 1)} prefetch={false}>Next</Link> : null}
              </div>
            </nav>
          ) : null}
        </section>

        <aside className="live-aside">
          {categories.length === 0 ? null : <nav className="panel live-categories" aria-labelledby="live-categories-heading">
            <h2 id="live-categories-heading">Top categories</h2>
            <ul>{categories.slice(0, sidebarCategories).map(category => {
              const active = category.name === view.category;
              return <li key={category.name}><Link href={homeHref({ ...view, category: active ? "" : category.name })} prefetch={false} aria-current={active ? "true" : undefined}>
                <span>{category.name}</span>
                <span className="live-category-count">{formatCount(category.streamCount)} live</span>
                <strong>{formatCount(category.viewerCount)}<span className="sr-only"> viewers</span></strong>
              </Link></li>;
            })}</ul>
          </nav>}
          <section className="panel" id="recent-streams">
            <h2>Recently ended</h2>
            {recentStreams == null ? (
              <EmptyState title="Ended streams are unavailable" description="Try loading them again." action={<RetryButton />} />
            ) : recentStreams.length === 0 ? (
              <EmptyState title="No ended streams yet" description="Streams appear here after they end." />
            ) : <ul className="ended-rows">{recentStreams.map(stream => <EndedRow key={stream.streamId} stream={stream} now={now} />)}</ul>}
          </section>
        </aside>
      </div>
      <p className="data-note">Live means seen live in the last {recentObservationMinutes} minutes. Viewer counts are from the same period.</p>
    </>
  );
}

function LiveRow({ stream, rank, view, now }: { stream: LiveStreamSummary; rank: number; view: HomeView; now: Date }) {
  const name = stream.broadcasterDisplayName ?? stream.broadcasterLogin ?? stream.broadcasterId;
  const title = stream.title ?? "Untitled stream";
  const recent = isRecentObservation(stream.lastSeenLiveAt, now);
  const fresh = stream.viewerCount != null && recent && isRecentObservation(stream.viewerObservedAt, now);
  const image = recent ? getSizedThumbnailUrl(stream.thumbnailUrl, 256, 144) : null;
  return <li className="live-row">
    <span className="live-rank" aria-hidden="true">{rank}</span>
    <span className="stream-preview" aria-hidden="true">
      {image == null ? <Avatar name={name} src={stream.broadcasterProfileImageUrl} size="small" /> : <StreamThumbnail src={image} priority={rank <= 4} />}
    </span>
    <div className="live-copy">
      {stream.broadcasterLogin == null ? <strong>{name}</strong> : <a className="live-name" href={`/channels/${encodeURIComponent(stream.broadcasterLogin)}`}>{name}</a>}
      <a className="live-title row-link" href={`/streams/${encodeURIComponent(stream.streamId)}`} title={title}>{title}</a>
    </div>
    <span className="live-category">{stream.categoryName == null ? null : <Link href={homeHref({ ...view, category: stream.categoryName })} prefetch={false}>{stream.categoryName}</Link>}</span>
    <span className="live-uptime">{recent
      ? <><span className="sr-only">Live for </span>{formatDuration((now.getTime() - Date.parse(stream.startedAt)) / 1000)}</>
      : <>Seen {formatRelativeTime(stream.lastSeenLiveAt, now)}</>}</span>
    <span className="live-viewers" data-fresh={fresh}>
      <strong>{formatCount(stream.viewerCount)}</strong><span className="sr-only"> viewers</span>
      {stream.viewerCount == null || fresh ? null : <time dateTime={stream.viewerObservedAt ?? undefined}>{formatRelativeTime(stream.viewerObservedAt, now)}</time>}
    </span>
  </li>;
}

function EndedRow({ stream, now }: { stream: RecentStreamSummary; now: Date }) {
  const name = stream.broadcasterDisplayName ?? stream.broadcasterLogin ?? stream.broadcasterId;
  const title = stream.title ?? "Untitled stream";
  return <li className="ended-row">
    <Avatar name={name} src={stream.broadcasterProfileImageUrl} size="small" />
    <div className="live-copy">
      {stream.broadcasterLogin == null ? <strong>{name}</strong> : <Link className="live-name" prefetch={false} href={`/channels/${encodeURIComponent(stream.broadcasterLogin)}`}>{name}</Link>}
      <Link className="live-title row-link" prefetch={false} href={`/streams/${encodeURIComponent(stream.streamId)}`} title={title}>{title}</Link>
    </div>
    <span className="ended-time">{formatRelativeTime(stream.endedAt, now)}
      {stream.endedAt == null ? null : <small>{formatDuration((Date.parse(stream.endedAt) - Date.parse(stream.startedAt)) / 1000)}</small>}</span>
  </li>;
}
