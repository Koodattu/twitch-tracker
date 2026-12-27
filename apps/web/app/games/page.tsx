import type { Metadata } from "next";
import Link from "next/link";
import { GameGrid } from "../game-grid";
import { getLiveStreams, getSceneInsights } from "../insights-data";
import { RetryButton } from "../retry-button";
import { isRecentObservation, summarizeLiveCategories } from "../stream-status";
import { EmptyState } from "../ui";

export const metadata: Metadata = { title: "Games" };

export default async function GamesPage({ searchParams }: { searchParams: Promise<{ show?: string | string[] }> }) {
  const popular = (await searchParams).show === "popular";
  const now = new Date();
  const games = popular
    ? (await getSceneInsights())?.topCategories.map(({ id, name, viewers, channelCount }) => ({ id, name, viewers, channels: channelCount })) ?? null
    : await getLiveStreams().then((streams) => streams == null ? null : summarizeLiveCategories(streams.filter((stream) => isRecentObservation(stream.lastSeenLiveAt, now)), now)
      .flatMap(({ id, name, viewerCount, streamCount }) => id == null ? [] : [{ id, name, viewers: viewerCount, channels: streamCount }]));
  return <>
    <section className="page-bar page-bar-controls">
      <h1>Games</h1>
      <nav className="segmented" aria-label="Show games">
        <Link href="/games" prefetch={false} aria-current={popular ? undefined : "page"}>Live now</Link>
        <Link href="/games?show=popular" prefetch={false} aria-current={popular ? "page" : undefined}>Last 4 weeks</Link>
      </nav>
    </section>
    {games == null ? <section className="panel"><EmptyState title="Games could not be loaded" action={<RetryButton />} /></section>
      : games.length === 0 ? <section className="panel"><EmptyState title="Nobody is live right now" action={<Link className="button button-secondary" href="/games?show=popular" prefetch={false}>See the last 4 weeks</Link>} /></section>
      : <GameGrid games={games} channelsLabel={popular ? "channels" : "live"} />}
  </>;
}
