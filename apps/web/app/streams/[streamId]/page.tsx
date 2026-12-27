import type { Metadata } from "next";
import type { ChannelOverview, StreamOverview } from "@twitch-tracker/shared";
import { getApiData, getPublicApiInit } from "../../api-client";
import { formatCount } from "../../format";
import { EmptyState, MetricCard } from "../../ui";
import { RetryButton } from "../../retry-button";
import { StreamActivityChart } from "./activity-chart";
import { EventTimeline } from "./detail-ui";
import { getStreamSession } from "./stream-data";
import { AllStreamEventsLink } from "./stream-navigation";

export const metadata: Metadata = { title: "Stream overview" };

export default async function StreamPage({ params }: { params: Promise<{ streamId: string }> }) {
  const { streamId } = await params;
  const init = { ...await getPublicApiInit(), cache: "no-store" as const };
  const login = (await getStreamSession(streamId))?.broadcasterLogin;
  const [activity, channel] = await Promise.all([
    getApiData<StreamOverview>(`/api/streams/${encodeURIComponent(streamId)}/overview`, init),
    login == null ? null : getApiData<ChannelOverview>(`/api/channels/${encodeURIComponent(login)}/overview?days=30`, init)
  ]);
  if (activity == null) return <section className="panel"><EmptyState title="Stream activity could not be loaded" action={<RetryButton />} /></section>;
  const usual = channel?.totals;
  const compare = (value: number | null | undefined) => value == null ? undefined : `Last 30 days: ${formatCount(value)}`;
  return <>
    <section className="stat-row" aria-label="Stream summary">
      <MetricCard label="Average viewers" value={formatCount(activity.totals.viewerCountAvg)} detail={compare(usual?.viewerCountAvg)} />
      <MetricCard label="Peak viewers" value={formatCount(activity.totals.viewerCountMax)} detail={compare(usual?.viewerCountMax)} />
      <MetricCard label="Chat messages" value={formatCount(activity.totals.messageCount)} />
      <MetricCard label="Most chatters at once" value={formatCount(activity.totals.activeChatterCountMax)} />
    </section>
    <StreamActivityChart activity={activity} streamId={streamId} />
    <section className="panel">
      <div className="panel-header"><div className="panel-heading"><h2>Events</h2></div><AllStreamEventsLink streamId={streamId} /></div>
      <EventTimeline events={activity.events} />
    </section>
  </>;
}
