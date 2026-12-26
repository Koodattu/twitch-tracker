import type { Metadata } from "next";
import Link from "next/link";
import type { ChannelDirectoryEntry, DetailPage } from "@twitch-tracker/shared";
import { getApiData, getDetailPageNumber, getPublicApiInit } from "../api-client";
import { formatRelativeTime } from "../format";
import { Avatar, EmptyState } from "../ui";
import { RetryButton } from "../retry-button";
import { StreamStatusBadge } from "../stream-status-badge";

export const metadata: Metadata = { title: "Channels" };

export default async function ChannelsPage({ searchParams }: { searchParams: Promise<{ q?: string | string[]; page?: string | string[] }> }) {
  const search = await searchParams;
  const query = typeof search.q === "string" ? search.q.trim().slice(0, 100) : "";
  const page = getDetailPageNumber(typeof search.page === "string" ? search.page : undefined);
  const filters = query === "" ? {} : { q: query };
  const href = (target: number) => `/channels?${new URLSearchParams({ ...filters, page: String(target) })}`;
  const channels = await getApiData<DetailPage<ChannelDirectoryEntry>>(`/api/channels?${new URLSearchParams({ ...filters, page: String(page) })}`, { ...await getPublicApiInit(), cache: "no-store" });
  const now = new Date();

  return <>
    <section className="page-bar">
      <h1>{query === "" ? "Channels" : `Results for “${query}”`}</h1>
      {query === "" ? <p>Latest broadcast first</p> : <Link className="text-link" href="/channels" prefetch={false}>Clear search</Link>}
    </section>
    <section className="panel" aria-label="Channel list">
      {channels == null ? <EmptyState title="Channels are unavailable" description="The channel directory could not be loaded. Try again to keep your search." action={<RetryButton />} />
        : channels.items.length === 0 ? <EmptyState
          title={page > 1 ? "No channels on this page" : query === "" ? "No channels recorded yet" : "No matching channels"}
          description={page > 1 ? "Return to the first page of these results." : query === "" ? "Channels will appear after a Finnish stream has been observed." : "Try a channel name, Twitch login, latest stream title or category. Only channels already observed by this tracker are included."}
          action={page > 1 ? <Link className="button button-secondary" href={href(1)} prefetch={false}>First page</Link> : query === "" ? undefined : <Link className="button button-secondary" href="/channels" prefetch={false}>Browse channels</Link>} />
        : <ul className="channel-directory-list">{channels.items.map(channel => {
          const name = channel.displayName ?? channel.login;
          return <li className="channel-directory-row" key={channel.twitchUserId}>
            <Avatar name={name} src={channel.profileImageUrl} />
            <div className="channel-directory-identity">
              <Link className="live-name row-link" href={`/channels/${encodeURIComponent(channel.login)}`} prefetch={false}>{name}</Link>
              {name.toLowerCase() === channel.login ? null : <span className="muted">@{channel.login}</span>}
            </div>
            <div className="channel-directory-broadcast">
              <Link className="live-title" href={`/streams/${encodeURIComponent(channel.latestStreamId)}`} prefetch={false}>{channel.latestTitle ?? "Untitled stream"}</Link>
              <span className="muted">{channel.latestCategoryName ?? "Category unavailable"}</span>
            </div>
            <div className="channel-directory-time">
              {channel.endedAt == null ? <><StreamStatusBadge stream={channel} now={now} />
                <time dateTime={channel.startedAt}>Started {formatRelativeTime(channel.startedAt, now)}</time></>
                : <time dateTime={channel.endedAt}>Ended {formatRelativeTime(channel.endedAt, now)}</time>}
            </div>
          </li>;
        })}</ul>}
      {channels == null || (channels.items.length === 0 && page === 1) ? null : <nav className="pagination" aria-label="Channel result pages">
        <span>Page {page} · {channels.items.length} {channels.items.length === 1 ? "channel" : "channels"}</span>
        <div className="pagination-actions">
          {page > 1 ? <Link className="button button-secondary" href={href(page - 1)} prefetch={false}>Previous</Link> : null}
          {channels.hasMore ? <Link className="button button-secondary" href={href(page + 1)} prefetch={false}>Next</Link> : null}
        </div>
      </nav>}
    </section>
  </>;
}
