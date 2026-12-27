import type { LiveStreamSummary, RecentStreamSummary } from "@twitch-tracker/shared";
import type { Metadata } from "next";
import Link from "next/link";
import { getApiData, getDetailPageNumber, getPublicApiInit } from "../api-client";
import { CategoryArt } from "../category-art";
import { formatCount, formatDuration, formatRelativeTime } from "../format";
import { LiveRows } from "../live-list";
import { RetryButton } from "../retry-button";
import { rankLiveStreams, summarizeLiveCategories, summarizeLiveObservations } from "../stream-status";
import { Avatar, EmptyState } from "../ui";

export const metadata: Metadata = { title: "Live streams" };

const pageSize = 100;
const sidebarCategories = 12;

type LiveView = { sort: "viewers" | "newest"; category: string };

function liveHref({ sort, category }: LiveView, page = 1) {
  const query = new URLSearchParams();
  if (sort !== "viewers") query.set("sort", sort);
  if (category !== "") query.set("category", category);
  if (page > 1) query.set("page", String(page));
  return query.size === 0 ? "/live" : `/live?${query}`;
}

export default async function LivePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const search = await searchParams;
  // A revalidated fetch can serve arbitrarily old data on the first visit after idle.
  const apiInit = { ...await getPublicApiInit(), cache: "no-store" as const };
  const [streamResponse, recentStreams] = await Promise.all([
    getApiData<LiveStreamSummary[]>("/api/streams/live", apiInit),
    getApiData<RecentStreamSummary[]>("/api/streams/recent?limit=8&status=ended&finnish=true", apiInit)
  ]);
  const streams = streamResponse ?? [];
  const now = new Date();
  const view: LiveView = {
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
      <section className="page-bar">
        <h1>Live streams</h1>
        {streamResponse == null ? null : <p className="live-totals">
          <span><strong>{formatCount(summary.recentCount)}</strong> live</span>
          <span><strong>{formatCount(summary.viewerCount)}</strong> viewers</span>
        </p>}
        <a className="recent-jump text-link" href="#recent-streams">Recently ended</a>
      </section>

      <div className="broadcasts">
        <section className="panel" aria-label="Live Finnish streams">
          <div className="live-toolbar">
            <nav className="segmented" aria-label="Live stream order">
              {(["viewers", "newest"] as const).map(sort =>
                <Link key={sort} href={liveHref({ ...view, sort })} prefetch={false} aria-current={view.sort === sort ? "page" : undefined}>
                  {sort === "viewers" ? "Most viewers" : "Newest"}
                </Link>)}
            </nav>
            {view.category === "" ? null : <Link className="filter-chip" href={liveHref({ ...view, category: "" })} prefetch={false}>
              <span>{view.category}</span><span aria-hidden="true">×</span><span className="sr-only">Show all games</span>
            </Link>}
          </div>
          {streamResponse == null ? (
            <EmptyState title="Live streams could not be loaded" action={<RetryButton />} />
          ) : rankedStreams.length === 0 ? (
            view.category === ""
              ? <EmptyState title="Nobody is live right now" action={<Link className="button button-secondary" href="/channels">Browse channels</Link>} />
              : <EmptyState title={`Nobody is live in ${view.category}`} action={<Link className="button button-secondary" href="/games" prefetch={false}>Browse games</Link>} />
          ) : <LiveRows streams={rankedStreams} now={now} start={pageOffset + 1} />}
          {totalPages > 1 ? (
            <nav className="pagination" aria-label="Live ranking pages">
              <span>{formatCount(pageOffset + 1)} to {formatCount(pageOffset + rankedStreams.length)} of {formatCount(ordered.length)}</span>
              <div className="pagination-actions">
                {page > 1 ? <Link className="button button-secondary" href={liveHref(view, page - 1)} prefetch={false}>Previous</Link> : null}
                {page < totalPages ? <Link className="button button-secondary" href={liveHref(view, page + 1)} prefetch={false}>Next</Link> : null}
              </div>
            </nav>
          ) : null}
        </section>

        <aside className="live-aside">
          {categories.length === 0 ? null : <nav className="panel live-categories" aria-labelledby="live-categories-heading">
            <h2 id="live-categories-heading">Filter by game</h2>
            <ul>{categories.slice(0, sidebarCategories).map(category => {
              const active = category.name === view.category;
              return <li key={category.name}><Link href={liveHref({ ...view, category: active ? "" : category.name })} prefetch={false} aria-current={active ? "true" : undefined}>
                <CategoryArt id={category.id} />
                <span className="live-category-name">{category.name}</span>
                <span className="live-category-count">{formatCount(category.streamCount)} live</span>
                <strong>{formatCount(category.viewerCount)}<span className="sr-only"> viewers</span></strong>
              </Link></li>;
            })}</ul>
          </nav>}
          <section className="panel" id="recent-streams">
            <h2>Recently ended</h2>
            {recentStreams == null ? (
              <EmptyState title="Ended streams could not be loaded" action={<RetryButton />} />
            ) : recentStreams.length === 0 ? (
              <EmptyState title="No ended streams yet" />
            ) : <ul className="ended-rows">{recentStreams.map(stream => <EndedRow key={stream.streamId} stream={stream} now={now} />)}</ul>}
          </section>
        </aside>
      </div>
    </>
  );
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
