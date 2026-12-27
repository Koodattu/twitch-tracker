import type { Metadata } from "next";
import { cache } from "react";
import { CategoryArt } from "../../category-art";
import { ChannelRanking } from "../../channel-ranking";
import { DayChart } from "../../day-chart";
import { formatCount } from "../../format";
import { WhenToStream } from "../../insight-sections";
import { getCategoryInsights, getLiveStreams } from "../../insights-data";
import { LiveRows } from "../../live-list";
import { RetryButton } from "../../retry-button";
import { rankLiveStreams, summarizeLiveObservations } from "../../stream-status";
import { EmptyState, MetricCard } from "../../ui";

type Props = { params: Promise<{ id: string }> };

const getCategory = cache(getCategoryInsights);

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return { title: (await getCategory((await params).id))?.name ?? "Game" };
}

export default async function GamePage({ params }: Props) {
  const { id } = await params;
  const [category, allStreams] = await Promise.all([getCategory(id), getLiveStreams()]);
  if (category == null) return <section className="panel"><EmptyState title="This game could not be loaded" action={<RetryButton />} /></section>;
  const now = new Date();
  const streams = rankLiveStreams((allStreams ?? []).filter((stream) => stream.categoryId === id), now, "viewers");
  const summary = summarizeLiveObservations(streams, now);
  const { insights } = category;
  return <>
    <section className="game-header">
      <CategoryArt id={id} size="large" />
      <div>
        <h1>{category.name}</h1>
        <p className="live-totals">{summary.recentCount === 0 ? "Nobody is live right now" : <>
          <span><strong>{formatCount(summary.recentCount)}</strong> live</span>
          <span><strong>{formatCount(summary.viewerCount)}</strong> viewers</span></>}</p>
      </div>
    </section>
    {streams.length === 0 ? null : <section className="panel" aria-labelledby="game-live">
      <div className="panel-header"><h2 id="game-live">Live now</h2></div>
      <LiveRows streams={streams} now={now} showCategory={false} />
    </section>}
    {insights == null ? <section className="panel"><EmptyState title="No Finnish streams in the last 4 weeks" /></section> : <>
      <h2 className="period-heading">Last 4 weeks</h2>
      <section className="stat-row" aria-label="Last 4 weeks">
        <MetricCard label="Average viewers" value={formatCount(insights.totals.viewers)} />
        <MetricCard label="Hours watched" value={formatCount(insights.totals.hoursWatched)} />
        <MetricCard label="Hours streamed" value={formatCount(insights.totals.liveHours)} />
        <MetricCard label="Channels" value={formatCount(insights.totals.channelCount)} />
      </section>
      <section className="panel" aria-labelledby="game-when">
        <div className="panel-header"><h2 id="game-when">When to stream {category.name}</h2></div>
        <WhenToStream insights={insights} label={category.name} />
      </section>
      <div className="split-columns">
        <section className="panel" aria-labelledby="game-days">
          <div className="panel-header"><h2 id="game-days">Day by day</h2></div>
          <DayChart days={insights.daily} label={category.name} />
        </section>
        <section className="panel" aria-labelledby="game-channels">
          <div className="panel-header"><h2 id="game-channels">Top channels</h2></div>
          <ChannelRanking channels={insights.topChannels.map((channel) => ({ ...channel, category: null }))} figure={(channel) => ({ value: formatCount(channel.viewerCountAvg), label: "avg viewers" })} />
        </section>
      </div>
    </>}
  </>;
}
