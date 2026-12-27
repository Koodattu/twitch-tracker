import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ChannelRanking } from "./channel-ranking";
import { formatCount } from "./format";
import { GameGrid } from "./game-grid";
import { getLiveStreams, getSceneInsights } from "./insights-data";
import { LiveRows, StreamCards } from "./live-list";
import { RetryButton } from "./retry-button";
import { SlotList } from "./slot-list";
import { isRecentObservation, rankLiveStreams, summarizeLiveCategories, summarizeLiveObservations } from "./stream-status";
import { EmptyState } from "./ui";
import { WeekAurora } from "./week-aurora";
import { describeNow } from "./week";

export const metadata: Metadata = { title: { absolute: "Twitch Tracker: Finnish Twitch right now" } };

const featured = 5;
const listed = 10;

export default async function HomePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const search = await searchParams;
  const query = typeof search.q === "string" ? search.q.trim().slice(0, 100) : "";
  if (query !== "") redirect(`/channels?${new URLSearchParams({ q: query })}`);
  // The full live list used to be here, so keep its shared links working.
  const filters = Object.entries(search).filter((entry): entry is [string, string] => ["sort", "category", "page"].includes(entry[0]) && typeof entry[1] === "string");
  if (filters.length > 0) redirect(`/live?${new URLSearchParams(filters)}`);

  const [streams, insights] = await Promise.all([getLiveStreams(), getSceneInsights()]);
  const now = new Date();
  const ranked = rankLiveStreams(streams ?? [], now, "viewers").filter((stream) => isRecentObservation(stream.lastSeenLiveAt, now));
  const summary = summarizeLiveObservations(ranked, now);
  const games = summarizeLiveCategories(ranked, now).flatMap(({ id, name, viewerCount, streamCount }) => id == null ? [] : [{ id, name, viewers: viewerCount, channels: streamCount }]);
  const comparison = insights == null ? null : describeNow(summary.viewerCount, insights.week, now);

  return <>
    <section className="hero" aria-labelledby="hero-heading">
      <div className="hero-copy">
        <h1 id="hero-heading">Finnish Twitch right now</h1>
        {streams == null ? null : <p className="hero-totals">
          <span><strong>{formatCount(summary.viewerCount)}</strong> viewers</span>
          <span><strong>{formatCount(summary.recentCount)}</strong> channels live</span>
        </p>}
        {comparison == null ? null : <p className="hero-note">{comparison}</p>}
      </div>
      {insights == null ? null : <Link className="hero-week" href="/analytics" prefetch={false}>
        <WeekAurora week={insights.week} now={now} />
        <span className="hero-week-label">Viewers in a typical week</span>
      </Link>}
    </section>

    {streams == null ? <section className="panel"><EmptyState title="Live streams could not be loaded" action={<RetryButton />} /></section>
      : ranked.length === 0 ? <section className="panel"><EmptyState title="Nobody is live right now" action={<Link className="button button-secondary" href="/channels">Browse channels</Link>} /></section>
      : <section className="section" aria-labelledby="top-streams">
        <div className="section-heading"><h2 id="top-streams">Most watched</h2><Link className="text-link" href="/live" prefetch={false}>All live streams</Link></div>
        <StreamCards streams={ranked.slice(0, featured)} now={now} />
      </section>}

    {games.length === 0 ? null : <section className="section" aria-labelledby="live-games">
      <div className="section-heading"><h2 id="live-games">Games live now</h2><Link className="text-link" href="/games" prefetch={false}>All games</Link></div>
      <GameGrid games={games.slice(0, 8)} channelsLabel="live" compact />
    </section>}

    <div className="home-columns">
      <div className="home-main">
        {ranked.length <= featured ? null : <section className="panel" aria-labelledby="more-streams">
          <div className="panel-header"><h2 id="more-streams">Also live</h2><Link className="text-link" href="/live" prefetch={false}>See all {formatCount(ranked.length)}</Link></div>
          <LiveRows streams={ranked.slice(featured, featured + listed)} now={now} start={featured + 1} />
        </section>}
      </div>
      {insights == null ? null : <aside className="home-aside">
        {insights.bestSlots.length === 0 ? null : <section className="panel" aria-labelledby="home-slots">
          <div className="panel-header"><h2 id="home-slots">Best times to stream</h2><Link className="text-link" href="/analytics#when" prefetch={false}>By game</Link></div>
          <SlotList slots={insights.bestSlots.slice(0, 3)} viewersLabel="watching" />
        </section>}
        {insights.risingChannels.length === 0 ? null : <section className="panel" aria-labelledby="home-rising">
          <div className="panel-header"><h2 id="home-rising">Growing channels</h2></div>
          <ChannelRanking ranked={false} channels={insights.risingChannels.slice(0, 5)} figure={(channel) => ({ value: formatCount(channel.viewerCountAvg), label: `viewers, was ${formatCount(channel.previousViewerCountAvg)}` })} />
        </section>}
      </aside>}
    </div>
  </>;
}
