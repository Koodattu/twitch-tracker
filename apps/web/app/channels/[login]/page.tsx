import Link from "next/link";
import type { ChannelOverview } from "@twitch-tracker/shared";
import { getApiData, getPublicApiInit } from "../../api-client";
import { formatCount, formatDateTime, formatDay, formatDuration, formatRelativeTime } from "../../format";
import { DetailUnavailable } from "../../detail-ui";
import { EmptyState, MetricCard } from "../../ui";
import { StreamStatusBadge } from "../../stream-status-badge";
import { channelStreamHref } from "../../channel-return";
import { ViewerTrendChart } from "./viewer-trend-chart";
import { CategoryArt } from "./category-art";
import { channelViewQuery, readChannelView, type ChannelSearch } from "./channel-view";
import { PeriodControls } from "./period-controls";
import { ChannelSessionList } from "./session-list";

export default async function ChannelPage({ params, searchParams }: { params: Promise<{ login: string }>; searchParams: Promise<ChannelSearch> }) {
  const { login } = await params;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const view = readChannelView(await searchParams, today);
  const pathname = `/channels/${encodeURIComponent(login)}`;
  const toDay = view.end ?? today;
  const fromDay = new Date(Date.parse(toDay) - (view.days - 1) * 86_400_000).toISOString().slice(0, 10);
  const controls = <PeriodControls pathname={pathname} fromDay={fromDay} toDay={toDay} today={today} />;
  const overview = await getApiData<ChannelOverview>(`/api/channels/${encodeURIComponent(login)}/overview?${new URLSearchParams({ days: String(view.days), end: toDay })}`, { ...await getPublicApiInit(), cache: "no-store" });
  if (overview == null) return <div className="channel-overview">{controls}<section className="panel"><DetailUnavailable /></section></div>;
  const { totals, liveSession, topCategories } = overview;
  const returnTo = `${pathname}?${channelViewQuery(view)}`;
  const streamPath = `${pathname}/streams?${channelViewQuery({ ...view, day: undefined })}`;
  const chatDays = overview.daily.filter((day) => day.messageCount > 0);
  const busiestChat = [...chatDays].sort((a, b) => b.messageCount - a.messageCount)[0];
  return <div className="channel-overview">
    {view.invalid ? <p className="data-note" role="status">Some view options were invalid. Showing the valid period and selections below.</p> : null}
    {liveSession == null ? null : <Link className="channel-live" href={channelStreamHref(liveSession.twitchStreamId, returnTo)} prefetch={false}>
      <StreamStatusBadge stream={liveSession} now={now} /><strong>{liveSession.latestTitle ?? "Latest stream session"}</strong>
      <span className="muted">{liveSession.latestCategoryName == null ? "" : `${liveSession.latestCategoryName} · `}Seen live {formatRelativeTime(liveSession.lastSeenLiveAt, now)}</span>
      <span className="channel-live-action">View stream</span>
    </Link>}
    {controls}
    <section className="stat-row" aria-label={`Channel summary for ${overview.fromDay} to ${overview.toDay}`}>
      <MetricCard label="Average viewers" value={formatCount(totals?.viewerCountAvg)} />
      <MetricCard label="Peak viewers" value={formatCount(totals?.viewerCountMax)} />
      <MetricCard label="Hours streamed" value={totals == null ? "—" : `${formatCount(Math.round(totals.liveSeconds / 3600 * 10) / 10)}h`} />
      <MetricCard label="Streams started" value={formatCount(totals?.streamCount)} />
    </section>
    <ViewerTrendChart key={`${overview.fromDay}:${overview.toDay}`} overview={overview} login={login} />
    <div className="channel-discovery-grid">
      <section className="panel">
        <div className="panel-header"><div className="panel-heading"><h2>Top categories</h2><p>Share of streamed time{overview.categoryCount > topCategories.length ? ` · Top ${topCategories.length} of ${formatCount(overview.categoryCount)}` : ""}</p></div></div>
        {topCategories.length === 0 ? <EmptyState title="No category history yet" description="Games and categories will appear as more stream activity is observed." /> : <ol className="channel-category-list">{topCategories.map(category => {
          const share = Math.round(category.liveSeconds / overview.categorySeconds * 100);
          return <li key={category.id}>
            <CategoryArt id={category.id} />
            <div><h3>{category.name}</h3>
              <meter className="channel-share" min={0} max={100} value={share} aria-label={`${category.name}: ${share}% of classified airtime`} /></div>
            <span className="channel-category-time"><strong>{formatDuration(category.liveSeconds)}</strong><small>{share}%</small></span>
            <span className="channel-category-time"><strong>{formatCount(category.viewerCountAvg)}</strong><small>avg viewers</small></span>
          </li>;
        })}</ol>}
      </section>
      <section className="panel">
        <div className="panel-header"><div className="panel-heading"><h2>Chat activity</h2><p>Captured messages only</p></div></div>
        {chatDays.length === 0 ? <EmptyState title="No chat activity recorded" description="Chat isn’t captured for every stream. This doesn’t mean nobody was chatting." /> : <div className="channel-chat-body">
          <div className="channel-chat-total"><strong>{formatCount(totals?.messageCount)}</strong><span>messages captured</span></div>
          <div className="channel-chat-fact"><span>Days with captured chat</span><strong>{formatCount(chatDays.length)}</strong></div>
          {busiestChat == null ? null : <div className="channel-chat-fact"><span>Busiest day<small>{formatDay(busiestChat.day)}</small></span><strong>{formatCount(busiestChat.messageCount)}<small>messages</small></strong></div>}
        </div>}
      </section>
    </div>
    <section className="panel">
      <div className="panel-header"><div className="panel-heading"><h2>Recent streams</h2></div><Link className="text-link" href={streamPath} prefetch={false}>All streams</Link></div>
      {overview.recentSessions.length === 0 ? <EmptyState title="No streams recorded yet" description="Recent streams will appear here when this channel goes live." />
        : <ChannelSessionList sessions={overview.recentSessions.slice(0, 5)} returnTo={returnTo} />}
    </section>
    <details className="channel-methodology"><summary>About these numbers</summary><p>Stream time is split across UTC days and limited to this period. Audience averages are weighted by observed time; observations are carried forward for up to {formatDuration(overview.observationGapSeconds)}, with longer gaps left uncounted. Category shares use only airtime with a known category. Missing data is shown as a dash, not zero.</p><p>Audience observed for {formatDuration(overview.viewerSeconds)}. Categories observed for {formatDuration(overview.categorySeconds)}. Chat totals can take a few minutes to update, only include captured activity and can include Shared Chat. Loaded {formatDateTime(overview.asOf)}.</p></details>
  </div>;
}
