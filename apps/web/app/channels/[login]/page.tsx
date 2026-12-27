import type { Metadata } from "next";
import { Suspense } from "react";
import Link from "next/link";
import { addDays, finnishDay, type ChannelInsights, type ChannelOverview, type ChannelProfile, type ChannelSession, type DetailPage } from "@twitch-tracker/shared";
import { getApiData, getDetailPageNumber, getPublicApiInit } from "../../api-client";
import { CategoryArt, gameHref } from "../../category-art";
import { channelStreamHref } from "../../channel-return";
import { DetailPagination } from "../../detail-ui";
import { formatCount, formatDay, formatDuration, formatRelativeTime } from "../../format";
import { RetryButton } from "../../retry-button";
import { StreamStatusBadge } from "../../stream-status-badge";
import { Avatar, EmptyState, MetricCard } from "../../ui";
import { ChannelInsightPanels, ChannelRank } from "./channel-insights";
import { channelViewQuery, readChannelView, type ChannelSearch } from "./channel-view";
import { PeriodControls } from "./period-controls";
import { ChannelSessionList } from "./session-list";
import { ViewerTrendChart } from "./viewer-trend-chart";
import "./channel.css";

type Props = { params: Promise<{ login: string }>; searchParams: Promise<ChannelSearch> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: (await params).login };
}

export default async function ChannelPage({ params, searchParams }: Props) {
  const { login } = await params;
  const search = await searchParams;
  const now = new Date();
  const today = finnishDay(now);
  const view = readChannelView(search, today);
  const page = getDetailPageNumber(typeof search.page === "string" ? search.page : undefined);
  const pathname = `/channels/${encodeURIComponent(login)}`;
  const toDay = view.end ?? today;
  const fromDay = addDays(toDay, 1 - view.days);
  const init = { ...await getPublicApiInit(), cache: "no-store" as const };
  const read = <T,>(path: string) => getApiData<T>(`/api/channels/${encodeURIComponent(login)}${path}`, init);
  // Statistics can take longer than the rest, so they arrive after the page is shown.
  const insights = read<ChannelInsights>("/insights");
  const [channel, overview, sessions] = await Promise.all([
    read<ChannelProfile>(""),
    read<ChannelOverview>(`/overview?${new URLSearchParams({ days: String(view.days), end: toDay })}`),
    read<DetailPage<ChannelSession>>(`/sessions?${new URLSearchParams({ page: String(page), ...(view.streams == null ? {} : { day: view.streams }) })}`)
  ]);
  if (channel == null) return <section className="panel"><EmptyState title="This channel could not be loaded" description="It may be hidden, or not tracked yet." action={<RetryButton />} /></section>;
  const name = channel.displayName ?? channel.login ?? login;
  const filters = Object.fromEntries(new URLSearchParams(channelViewQuery(view)));
  const returnTo = `${pathname}?${new URLSearchParams({ ...filters, ...(page > 1 ? { page: String(page) } : {}) })}`;
  const live = overview?.liveSession;
  return <div className="channel-overview">
    <section className="channel-header">
      <Avatar name={name} src={channel.profileImageUrl} size="large" />
      <div className="channel-identity">
        <h1>{name}</h1>
        <Suspense fallback={null}><ChannelRank insights={insights} /></Suspense>
        {channel.description == null || channel.description === "" ? null : <p title={channel.description}>{channel.description}</p>}
      </div>
      <a className="button button-secondary" href={`https://www.twitch.tv/${encodeURIComponent(channel.login ?? login)}`} target="_blank" rel="noreferrer">Open on Twitch</a>
    </section>
    {live == null ? null : <Link className="channel-live" href={channelStreamHref(live.twitchStreamId, returnTo)} prefetch={false}>
      <CategoryArt id={live.latestCategoryId} />
      <span className="channel-live-copy"><strong>{live.latestTitle ?? "Untitled stream"}</strong>
        <span className="muted">{live.latestCategoryName == null ? "" : `${live.latestCategoryName}, `}seen live {formatRelativeTime(live.lastSeenLiveAt, now)}</span></span>
      <StreamStatusBadge stream={live} now={now} />
    </Link>}
    <PeriodControls pathname={pathname} fromDay={fromDay} toDay={toDay} today={today} />
    {overview == null ? <section className="panel"><EmptyState title="Figures for this period could not be loaded" action={<RetryButton />} /></section> : <>
      <section className="stat-row" aria-label={`Summary for ${overview.fromDay} to ${overview.toDay}`}>
        <MetricCard label="Average viewers" value={formatCount(overview.totals?.viewerCountAvg)} />
        <MetricCard label="Peak viewers" value={formatCount(overview.totals?.viewerCountMax)} />
        <MetricCard label="Hours streamed" value={overview.totals == null ? "—" : formatCount(Math.round(overview.totals.liveSeconds / 3600))} />
        <MetricCard label="Chat messages" value={formatCount(overview.totals?.messageCount)} />
      </section>
      <ViewerTrendChart key={`${overview.fromDay}:${overview.toDay}`} overview={overview} login={login} />
      {overview.topCategories.length === 0 ? null : <section className="panel" aria-labelledby="channel-games">
        <div className="panel-header"><h2 id="channel-games">Games</h2></div>
        <ol className="channel-games">{overview.topCategories.map((category) => {
          const share = Math.round(category.liveSeconds / overview.categorySeconds * 100);
          return <li key={category.id}>
            <CategoryArt id={category.id} size="large" />
            <div><Link className="row-link" href={gameHref(category.id)} prefetch={false}>{category.name}</Link>
              <meter className="channel-share" min={0} max={100} value={share} aria-label={`${category.name}: ${share}% of streamed time`} />
              <small>{formatDuration(category.liveSeconds)}, {share}%</small>
              <small><strong>{formatCount(category.viewerCountAvg)}</strong> avg viewers</small></div>
          </li>;
        })}</ol>
      </section>}
    </>}
    <Suspense fallback={<section className="skeleton-panel" aria-hidden="true">{Array.from({ length: 6 }, (_, index) => <span className="skeleton-line skeleton-panel-row" key={index} />)}</section>}>
      <ChannelInsightPanels insights={insights} name={name} />
    </Suspense>
    <section className="panel" id="streams" aria-labelledby="channel-streams">
      <div className="panel-header"><h2 id="channel-streams">{view.streams == null ? "Streams" : `Streams on ${formatDay(view.streams)}`}</h2>
        {view.streams == null ? null : <Link className="text-link" href={`${pathname}?${channelViewQuery({ ...view, streams: undefined })}#streams`} prefetch={false}>All streams</Link>}
      </div>
      {sessions == null ? <EmptyState title="Streams could not be loaded" action={<RetryButton />} />
        : sessions.items.length === 0 ? <EmptyState title={view.streams == null ? "No streams here" : "No streams on this day"} />
        : <ChannelSessionList sessions={sessions.items} returnTo={returnTo} />}
      {sessions == null ? null : <DetailPagination page={sessions.page} hasMore={sessions.hasMore} pathname={pathname} filters={filters} hash="streams" />}
    </section>
  </div>;
}
