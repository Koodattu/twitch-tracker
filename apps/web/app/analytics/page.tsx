import type { Metadata } from "next";
import Link from "next/link";
import { CategoryArt, gameHref } from "../category-art";
import { ChannelRanking } from "../channel-ranking";
import { DayChart } from "../day-chart";
import { formatCount, formatDay } from "../format";
import { WhenToStream } from "../insight-sections";
import { getCategoryInsights, getSceneInsights } from "../insights-data";
import { RetryButton } from "../retry-button";
import { EmptyState, MetricCard } from "../ui";
import { GameSelect } from "./game-select";

export const metadata: Metadata = { title: "Analytics" };

const listedGames = 10;

export default async function AnalyticsPage({ searchParams }: { searchParams: Promise<{ game?: string | string[] }> }) {
  const { game } = await searchParams;
  const gameId = typeof game === "string" && /^\d{1,20}$/.test(game) ? game : "";
  const [scene, category] = await Promise.all([getSceneInsights(), gameId === "" ? null : getCategoryInsights(gameId)]);
  if (scene == null) return <>
    <section className="page-bar"><h1>Analytics</h1></section>
    <section className="panel"><EmptyState title="Statistics are being prepared" description="This takes about a minute." action={<RetryButton />} /></section>
  </>;
  const games = scene.topCategories;
  const options = [...games].sort((a, b) => a.name.localeCompare(b.name, "fi"));
  if (category != null && !options.some(({ id }) => id === category.id)) options.unshift({ ...category, viewers: 0, hoursWatched: 0, channelCount: 0 });
  const when = category == null ? scene : category.insights;
  return <>
    <section className="page-bar">
      <h1>Finnish Twitch in numbers</h1>
      <p>{formatDay(scene.fromDay)} to {formatDay(scene.toDay)}</p>
    </section>
    <section className="stat-row" aria-label="Last 4 weeks">
      <MetricCard label="Average viewers" value={formatCount(scene.totals.viewers)} />
      <MetricCard label="Hours watched" value={formatCount(scene.totals.hoursWatched)} />
      <MetricCard label="Hours streamed" value={formatCount(scene.totals.liveHours)} />
      <MetricCard label="Channels" value={formatCount(scene.totals.channelCount)} />
    </section>
    <section className="panel" id="when" aria-labelledby="when-heading">
      <div className="panel-header"><h2 id="when-heading">When to stream</h2><GameSelect games={options} selected={category?.id ?? ""} /></div>
      {when == null ? <EmptyState title="No Finnish streams in the last 4 weeks" /> : <WhenToStream key={category?.id ?? "all"} insights={when} label={category?.name ?? "All streams"} />}
    </section>
    <section className="panel" aria-labelledby="days-heading">
      <div className="panel-header"><h2 id="days-heading">Day by day</h2></div>
      <DayChart days={scene.daily} label="Finnish Twitch" />
    </section>
    <div className="triple-columns">
      <section className="panel" aria-labelledby="top-channels">
        <div className="panel-header"><h2 id="top-channels">Most watched channels</h2></div>
        <ChannelRanking channels={scene.topChannels} figure={(channel) => ({ value: formatCount(channel.hoursWatched), label: "hours watched" })} />
      </section>
      <section className="panel" aria-labelledby="top-games">
        <div className="panel-header"><h2 id="top-games">Most watched games</h2><Link className="text-link" href="/games?show=popular" prefetch={false}>All games</Link></div>
        <ol className="ranking">{games.slice(0, listedGames).map((item, index) => <li key={item.id}>
          <span className="ranking-position" aria-hidden="true">{index + 1}</span>
          <CategoryArt id={item.id} />
          <div className="live-copy"><Link className="live-name row-link" href={gameHref(item.id)} prefetch={false}>{item.name}</Link>
            <span className="ranking-category">{formatCount(item.channelCount)} channels</span></div>
          <span className="ranking-figure"><strong>{formatCount(item.hoursWatched)}</strong><small>hours watched</small></span>
        </li>)}</ol>
      </section>
      <section className="panel" aria-labelledby="rising-channels">
        <div className="panel-header"><h2 id="rising-channels">Growing channels</h2></div>
        {scene.risingChannels.length === 0 ? <EmptyState title="No growing channels in this period" /> :
          <ChannelRanking ranked={false} channels={scene.risingChannels} figure={(channel) => ({ value: formatCount(channel.viewerCountAvg), label: `viewers, was ${formatCount(channel.previousViewerCountAvg)}` })} />}
      </section>
    </div>
  </>;
}
