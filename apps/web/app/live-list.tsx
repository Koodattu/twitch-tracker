import Link from "next/link";
import type { LiveStreamSummary } from "@twitch-tracker/shared";
import { CategoryArt, CategoryLink } from "./category-art";
import { formatCount, formatDuration, formatRelativeTime, getSizedThumbnailUrl } from "./format";
import { isRecentObservation } from "./stream-status";
import { StreamThumbnail } from "./stream-thumbnail";
import { Avatar } from "./ui";

function readStream(stream: LiveStreamSummary, now: Date) {
  const recent = isRecentObservation(stream.lastSeenLiveAt, now);
  return {
    name: stream.broadcasterDisplayName ?? stream.broadcasterLogin ?? stream.broadcasterId,
    title: stream.title ?? "Untitled stream",
    recent,
    fresh: stream.viewerCount != null && recent && isRecentObservation(stream.viewerObservedAt, now),
    channelHref: stream.broadcasterLogin == null ? null : `/channels/${encodeURIComponent(stream.broadcasterLogin)}`,
    streamHref: `/streams/${encodeURIComponent(stream.streamId)}`
  };
}

export function LiveRows({ streams, now, start = 1, showCategory = true }: { streams: LiveStreamSummary[]; now: Date; start?: number; showCategory?: boolean }) {
  return <>
    <div className="live-row live-columns" data-category={showCategory} aria-hidden="true"><span>#</span><span /><span>Stream</span>{showCategory ? <span>Game</span> : null}<span>Live for</span><span>Viewers</span></div>
    <ol className="live-rows" start={start}>
      {streams.map((stream, index) => <LiveRow key={stream.streamId} stream={stream} rank={start + index} showCategory={showCategory} now={now} />)}
    </ol>
  </>;
}

function LiveRow({ stream, rank, showCategory, now }: { stream: LiveStreamSummary; rank: number; showCategory: boolean; now: Date }) {
  const { name, title, recent, fresh, channelHref, streamHref } = readStream(stream, now);
  const image = recent ? getSizedThumbnailUrl(stream.thumbnailUrl, 256, 144) : null;
  return <li className="live-row" data-category={showCategory}>
    <span className="live-rank" aria-hidden="true">{rank}</span>
    <span className="stream-preview" aria-hidden="true"><StreamThumbnail src={image} priority={rank <= 4} /></span>
    <div className="live-identity">
      <Avatar name={name} src={stream.broadcasterProfileImageUrl} size="small" />
      <div className="live-copy">
        {channelHref == null ? <strong>{name}</strong> : <Link className="live-name" href={channelHref} prefetch={false}>{name}</Link>}
        <Link className="live-title row-link" href={streamHref} prefetch={false} title={title}>{title}</Link>
      </div>
    </div>
    {showCategory ? <span className="live-category"><CategoryLink category={{ id: stream.categoryId, name: stream.categoryName }} /></span> : null}
    <span className="live-uptime">{recent
      ? <><span className="sr-only">Live for </span>{formatDuration((now.getTime() - Date.parse(stream.startedAt)) / 1000)}</>
      : <>Seen {formatRelativeTime(stream.lastSeenLiveAt, now)}</>}</span>
    <span className="live-viewers" data-fresh={fresh}>
      <strong>{formatCount(stream.viewerCount)}</strong><span className="sr-only"> viewers</span>
      {stream.viewerCount == null || fresh ? null : <time dateTime={stream.viewerObservedAt ?? undefined}>{formatRelativeTime(stream.viewerObservedAt, now)}</time>}
    </span>
  </li>;
}

/** Large previews for the most watched streams. */
export function StreamCards({ streams, now }: { streams: LiveStreamSummary[]; now: Date }) {
  return <ul className="stream-cards">{streams.map((stream, index) => {
    const { name, title, channelHref, streamHref } = readStream(stream, now);
    const image = index === 0 ? getSizedThumbnailUrl(stream.thumbnailUrl, 1280, 720) : getSizedThumbnailUrl(stream.thumbnailUrl, 640, 360);
    return <li className="stream-card" key={stream.streamId}>
      <span className="stream-preview" aria-hidden="true"><StreamThumbnail src={image} priority={index < 3} /></span>
      <span className="stream-card-viewers"><strong>{formatCount(stream.viewerCount)}</strong> viewers</span>
      <div className="stream-card-copy">
        <Avatar name={name} src={stream.broadcasterProfileImageUrl} size={index === 0 ? "medium" : "small"} />
        <div className="live-copy">
          {channelHref == null ? <strong>{name}</strong> : <Link className="live-name" href={channelHref} prefetch={false}>{name}</Link>}
          <Link className="live-title row-link" href={streamHref} prefetch={false} title={title}>{title}</Link>
          {stream.categoryName == null ? null : <span className="stream-card-game"><CategoryArt id={stream.categoryId} />{stream.categoryName}</span>}
        </div>
      </div>
    </li>;
  })}</ul>;
}
