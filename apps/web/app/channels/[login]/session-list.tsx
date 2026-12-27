import Link from "next/link";
import type { ChannelSession } from "@twitch-tracker/shared";
import { formatCount, formatDateTime, formatDuration, formatRelativeTime } from "../../format";
import { StreamStatusBadge } from "../../stream-status-badge";
import { channelStreamHref } from "../../channel-return";
import { CategoryArt } from "../../category-art";

export function ChannelSessionList({ sessions, returnTo }: { sessions: ChannelSession[]; returnTo: string }) {
  const now = new Date();
  return <ul className="channel-session-list">{sessions.map((session) => {
    const duration = Math.max(0, (new Date(session.endedAt ?? session.lastSeenLiveAt).getTime() - new Date(session.startedAt).getTime()) / 1000);
    return <li className="channel-session-card" key={session.twitchStreamId}>
      <CategoryArt id={session.latestCategoryId} />
      <div className="live-copy">
        <Link className="recent-stream-title row-link" href={channelStreamHref(session.twitchStreamId, returnTo)} prefetch={false}>{session.latestTitle ?? "Untitled stream"}</Link>
        {session.latestCategoryName == null ? null : <span className="muted">{session.latestCategoryName}</span>}
      </div>
      <time dateTime={session.startedAt}>{formatDateTime(session.startedAt)}</time>
      <div className="channel-session-viewers">
        <span><strong>{formatCount(session.viewerCountAvg)}</strong> avg viewers</span>
        <span><strong>{formatCount(session.viewerCountMax)}</strong> peak</span>
      </div>
      <div className="channel-session-length"><strong>{formatDuration(duration)}</strong>
        {session.endedAt == null ? <span title={`Last seen live ${formatRelativeTime(session.lastSeenLiveAt, now)}`}><StreamStatusBadge stream={session} now={now} /></span> : null}</div>
    </li>;
  })}</ul>;
}
