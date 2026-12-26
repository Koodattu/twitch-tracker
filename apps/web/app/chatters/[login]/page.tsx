import Link from "next/link";
import type { Metadata } from "next";
import { getApiData, getAuthenticatedApiInit, getViewer } from "../../api-client";
import { formatCount, formatDateTime, formatStatus } from "../../format";
import { RetryButton } from "../../retry-button";
import { Avatar, EmptyState, MetricCard, StatusPill } from "../../ui";

type ChatterSummary = {
  login: string;
  publicSummary: boolean;
  detailAvailable: boolean;
  hiddenBySubjectRequest?: boolean;
};

export async function generateMetadata({ params }: { params: Promise<{ login: string }> }): Promise<Metadata> {
  const { login } = await params;
  return { title: `${login} activity` };
}

type PrivateChatterProfile = {
  user: {
    twitchUserId: string;
    login: string | null;
    displayName: string | null;
    profileImageUrl: string | null;
  };
  summary: {
    messageCount: number;
    channelCount: number;
    firstMessageAt: string | null;
    lastMessageAt: string | null;
  };
  recentMessages: Array<{
    messageId: string;
    broadcasterLogin: string | null;
    broadcasterDisplayName: string | null;
    twitchStreamId: string | null;
    sentAt: string | null;
    receivedAt: string;
    rawText: string | null;
  }>;
  membershipEvents: Array<{
    id: string;
    eventType: string;
    source: string;
    confidence: number;
    broadcasterLogin: string | null;
    broadcasterDisplayName: string | null;
    twitchStreamId: string | null;
    eventAt: string | null;
    receivedAt: string;
  }>;
  membershipTotals: Array<{
    broadcasterUserId: string;
    broadcasterLogin: string | null;
    broadcasterDisplayName: string | null;
    appearances: number;
    matchedHours: number;
    estimatedHours: number;
  }>;
  presenceObservations: Array<{
    id: string;
    broadcasterLogin: string | null;
    broadcasterDisplayName: string | null;
    twitchStreamId: string | null;
    observedAt: string;
    source: string;
    confidence: number;
  }>;
};

export default async function ChatterPage({ params }: { params: Promise<{ login: string }> }) {
  const { login } = await params;
  const apiInit = await getAuthenticatedApiInit();
  const [summary, viewer] = await Promise.all([
    getApiData<ChatterSummary>(`/api/chatters/${encodeURIComponent(login)}`, apiInit),
    getViewer()
  ]);
  const profile = summary?.detailAvailable
    ? await getApiData<PrivateChatterProfile>(`/api/private/chatters/${encodeURIComponent(login)}`, apiInit)
    : null;
  const name = profile?.user.displayName ?? profile?.user.login ?? summary?.login ?? login;
  const detailLabel = viewer?.user?.isAdmin === true
    ? "Admin view"
    : profile == null
      ? "Limited public view"
      : "Private activity";

  return (
    <>
      <section className="page-title page-title-wide">
        <div className="breadcrumbs"><Link href="/">Live streams</Link><span>/</span><span>Observed chatter</span></div>
        <div className="page-heading-row">
          <div className="identity-heading">
            <Avatar name={name} src={profile?.user.profileImageUrl} size="large" />
            <div><span className="eyebrow">Chatter activity</span><h1>{name}</h1></div>
          </div>
          <StatusPill tone={profile == null ? "neutral" : viewer?.user?.isAdmin ? "accent" : "warning"}>{detailLabel}</StatusPill>
        </div>
        <p>Captured chat-room activity associated with this Twitch identity. Presence signals are evidence from chat, never proof of stream viewership.</p>
      </section>

      {summary == null || (summary.detailAvailable && profile == null) ? (
        <section className="panel"><EmptyState title="Chatter data unavailable" description="Try loading this activity again." action={<RetryButton />} /></section>
      ) : profile == null ? (
        <section className="panel">
          <div className="panel-header"><div className="panel-heading"><h2>Detailed activity is private</h2></div><StatusPill>Restricted</StatusPill></div>
          <EmptyState
            title={summary?.hiddenBySubjectRequest ? "Hidden by subject request" : "No detailed access"}
            description={summary?.hiddenBySubjectRequest
              ? "This public chatter summary has been hidden through the tracker’s privacy controls."
              : "Sign in to inspect your own captured messages. Administrators can inspect captured data across accounts."}
            action={<Link className="button" href="/me">Go to my data</Link>}
          />
        </section>
      ) : (
        <>
          <nav className="page-actions" aria-label="Chat activity"><a className="text-link" href="#presence">Presence by channel</a><a className="text-link" href="#signals">Recent signals</a></nav>
          <section className="stat-row" aria-label="Chatter summary">
            <MetricCard label="Messages captured" value={formatCount(profile.summary.messageCount)} detail={profile.summary.firstMessageAt == null ? "No first message timestamp" : `Since ${formatDateTime(profile.summary.firstMessageAt)}`} />
            <MetricCard label="Channels active" value={formatCount(profile.summary.channelCount)} />
            <MetricCard label="Presence observations" value={formatCount(profile.presenceObservations.length)} detail="Sampled chat-room evidence" />
            <MetricCard
              label="Last message"
              value={profile.summary.lastMessageAt == null ? "—" : "Recorded"}
              detail={profile.summary.lastMessageAt == null ? undefined : formatDateTime(profile.summary.lastMessageAt)}
            />
          </section>

          <section className="panel">
            <div className="panel-header"><div className="panel-heading"><h2>Recent messages</h2><p>Newest captured messages first</p></div><StatusPill tone="accent">{profile.recentMessages.length} loaded</StatusPill></div>
            {profile.recentMessages.length === 0 ? (
              <EmptyState title="No messages captured" description="No retained chat messages are connected to this chatter." />
            ) : (
              <div className="message-list">
                {profile.recentMessages.map((message) => (
                  <article className="message-item" key={message.messageId}>
                    <div className="message-meta">
                      <strong>{message.broadcasterLogin == null ? "Unknown channel" : <Link prefetch={false} href={`/channels/${message.broadcasterLogin}`}>{message.broadcasterDisplayName ?? message.broadcasterLogin}</Link>}</strong>
                      <span>{formatDateTime(message.sentAt ?? message.receivedAt)}</span>
                      {message.twitchStreamId == null ? <span>No linked stream</span> : <Link prefetch={false} href={`/streams/${message.twitchStreamId}`}>Open stream session</Link>}
                    </div>
                    <p className="message-body">{message.rawText ?? "Message text has been redacted."}</p>
                  </article>
                ))}
              </div>
            )}
          </section>

          <section className="panel" id="presence">
            <div className="panel-header"><div className="panel-heading"><h2>Chat presence by channel</h2><p>Each JOIN or PART counts as one appearance signal. Time is chat presence, not verified viewing.</p></div></div>
            <p className="data-note">Duration totals include processed streams older than seven days. Hours are estimated when events or connection records are missing. Recent signals are included in appearances.</p>
            {profile.membershipTotals.length === 0 ? <EmptyState title="No membership totals" description="No retained membership signals are connected to this chatter." /> : (
              <div className="table-scroll" role="region" aria-label="Chat presence totals by channel" tabIndex={0}>
                <table className="table">
                  <thead><tr><th scope="col">Channel</th><th className="number-cell" scope="col">Appearances</th><th className="number-cell" scope="col">Matched hours</th><th className="number-cell" scope="col">Estimated hours</th></tr></thead>
                  <tbody>{profile.membershipTotals.map(row => <tr key={row.broadcasterUserId}>
                    <td>{row.broadcasterLogin == null ? "Unknown channel" : <Link prefetch={false} href={`/channels/${row.broadcasterLogin}`}>{row.broadcasterDisplayName ?? row.broadcasterLogin}</Link>}</td>
                    <td className="number-cell">{formatCount(row.appearances)}</td>
                    <td className="number-cell">{row.matchedHours.toFixed(2)}</td>
                    <td className="number-cell">{row.estimatedHours.toFixed(2)}</td>
                  </tr>)}</tbody>
                </table>
              </div>
            )}
          </section>

          <section className="panel" id="signals">
            <div className="panel-header"><div className="panel-heading"><h2>Recent presence and membership</h2><p>Detailed membership signals are kept for seven days after a stream ends. Older signals become daily summaries.</p></div><StatusPill>{profile.presenceObservations.length + profile.membershipEvents.length} signals</StatusPill></div>
            {profile.presenceObservations.length === 0 && profile.membershipEvents.length === 0 ? (
              <EmptyState title="No presence evidence" description="No retained membership or presence observations are connected to this chatter." />
            ) : (
              <div className="table-scroll" role="region" aria-label="Chatter presence and membership evidence" tabIndex={0}>
                <table className="table">
                  <thead><tr><th scope="col">Time</th><th scope="col">Channel</th><th scope="col">Stream</th><th scope="col">Signal</th><th className="number-cell" scope="col">Confidence</th></tr></thead>
                  <tbody>
                    {profile.presenceObservations.slice(0, 80).map((observation) => (
                      <tr key={observation.id}>
                        <td className="time-cell">{formatDateTime(observation.observedAt)}</td>
                        <td>{observation.broadcasterLogin == null ? <span className="muted">Unknown</span> : <Link prefetch={false} href={`/channels/${observation.broadcasterLogin}`}>{observation.broadcasterDisplayName ?? observation.broadcasterLogin}</Link>}</td>
                        <td>{observation.twitchStreamId == null ? <span className="muted">Not linked</span> : <Link prefetch={false} href={`/streams/${observation.twitchStreamId}`}>Open session</Link>}</td>
                        <td><StatusPill>{formatStatus(observation.source)}</StatusPill></td><td className="number-cell">{observation.confidence}%</td>
                      </tr>
                    ))}
                    {profile.membershipEvents.slice(0, 80).map((event) => (
                      <tr key={event.id}>
                        <td className="time-cell">{formatDateTime(event.eventAt ?? event.receivedAt)}</td>
                        <td>{event.broadcasterLogin == null ? <span className="muted">Unknown</span> : <Link prefetch={false} href={`/channels/${event.broadcasterLogin}`}>{event.broadcasterDisplayName ?? event.broadcasterLogin}</Link>}</td>
                        <td>{event.twitchStreamId == null ? <span className="muted">Not linked</span> : <Link prefetch={false} href={`/streams/${event.twitchStreamId}`}>Open session</Link>}</td>
                        <td><StatusPill tone={event.eventType === "join" ? "success" : "neutral"}>{formatStatus(event.eventType)} · {formatStatus(event.source)}</StatusPill></td><td className="number-cell">{event.confidence}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <p className="data-note">Detailed rows are bounded and subject to retention, redaction, deletion, and tracking opt-out controls. An absent row does not prove an absent chat visit.</p>
        </>
      )}
    </>
  );
}
