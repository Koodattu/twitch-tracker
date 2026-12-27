import Link from "next/link";
import type { ReactNode } from "react";
import type { CategoryRef, ChannelRef } from "@twitch-tracker/shared";
import { CategoryArt } from "./category-art";
import { Avatar } from "./ui";

type Entry = ChannelRef & { category?: CategoryRef | null };

/** A ranked list of channels with their logo, main game and one figure each. */
export function ChannelRanking<T extends Entry>({ channels, figure, ranked = true }: { channels: T[]; figure: (channel: T) => { value: ReactNode; label: string }; ranked?: boolean }) {
  return <ol className="ranking">{channels.map((channel, index) => {
    const name = channel.displayName ?? channel.login;
    const { value, label } = figure(channel);
    return <li key={channel.login}>
      {ranked ? <span className="ranking-position" aria-hidden="true">{index + 1}</span> : null}
      <Avatar name={name} src={channel.profileImageUrl} size="small" />
      <div className="live-copy">
        <Link className="live-name row-link" href={`/channels/${encodeURIComponent(channel.login)}`} prefetch={false}>{name}</Link>
        {channel.category == null ? null : <span className="ranking-category"><CategoryArt id={channel.category.id} />{channel.category.name}</span>}
      </div>
      <span className="ranking-figure"><strong>{value}</strong><small>{label}</small></span>
    </li>;
  })}</ol>;
}
