import type { ChannelInsights } from "@twitch-tracker/shared";
import { ChannelRanking } from "../../channel-ranking";
import { formatCount } from "../../format";
import { SlotList } from "../../slot-list";
import { Avatar, EmptyState } from "../../ui";
import { formatShare } from "../../week";
import { WeekHeatmap } from "../../week-heatmap";

type Loading = { insights: Promise<ChannelInsights | null> };

export async function ChannelRank({ insights }: Loading) {
  const rank = (await insights)?.rank;
  return rank == null ? null : <p className="channel-rank"><strong>#{formatCount(rank.position)}</strong> most watched Finnish channel in the last 4 weeks</p>;
}

export async function ChannelInsightPanels({ insights, name }: Loading & { name: string }) {
  const data = await insights;
  if (data == null) return null;
  const { week, bestSlots, untriedSlots, audience, chatters } = data;
  const lists = [
    { heading: "Most messages", people: chatters?.byMessages ?? [], figure: (value: number) => ({ value: formatCount(value), label: "messages" }) },
    { heading: "Most time in chat", people: chatters?.byTime ?? [], figure: (value: number) => ({ value: formatCount(Math.round(value / 3600)), label: "hours" }) }
  ].filter(({ people }) => people.length > 0);
  return <>
    {week.every(({ hours }) => hours === 0) ? null : <section className="panel" aria-labelledby="channel-when">
      <div className="panel-header"><h2 id="channel-when">Best times to stream</h2><span className="muted">Last 90 days</span></div>
      <div className="when-grid">
        <WeekHeatmap label={name} slots={bestSlots} measures={[
          { label: "Viewers", unit: "average viewers", values: week.map(({ viewers }) => viewers) },
          { label: "Hours", unit: "hours streamed", values: week.map(({ hours }) => hours === 0 ? null : hours) }
        ]} />
        <div className="when-slots">
          <h3>Strongest so far</h3>
          {bestSlots.length === 0 ? <p className="muted">No time slot has been streamed often enough to compare.</p>
            : <SlotList slots={bestSlots} viewersLabel="average viewers" />}
          {untriedSlots.slots.length === 0 ? null : <>
            <h3>Worth trying</h3>
            <p className="muted">{untriedSlots.basis == null ? "Strong hours for Finnish channels" : `Strong hours for ${untriedSlots.basis.name}`} that {name} rarely uses.</p>
            <SlotList slots={untriedSlots.slots} viewersLabel="watching" />
          </>}
        </div>
      </div>
    </section>}
    {audience.length === 0 && lists.length === 0 ? null : <div className="triple-columns">
      {audience.length === 0 ? null : <section className="panel" aria-labelledby="channel-audience">
        <div className="panel-header"><h2 id="channel-audience">Their viewers also watch</h2></div>
        <ChannelRanking ranked={false} channels={audience} figure={(channel) => ({ value: formatShare(channel.share), label: `${formatCount(channel.shared)} shared` })} />
      </section>}
      {lists.map(({ heading, people, figure }) => <section className="panel" key={heading} aria-label={heading}>
        <div className="panel-header"><h2>{heading}</h2><span className="muted">4 weeks</span></div>
        <ol className="ranking">{people.map((person, index) => {
          const { value, label } = figure(person.value);
          const personName = person.displayName ?? person.login;
          return <li key={person.login}>
            <span className="ranking-position" aria-hidden="true">{index + 1}</span>
            <Avatar name={personName} src={person.profileImageUrl} size="small" />
            <strong className="live-name">{personName}</strong>
            <span className="ranking-figure"><strong>{value}</strong><small>{label}</small></span>
          </li>;
        })}</ol>
      </section>)}
    </div>}
    {audience.length > 0 || lists.length > 0 || week.some(({ hours }) => hours > 0) ? null : <section className="panel"><EmptyState title="Not enough streams for statistics yet" /></section>}
  </>;
}
