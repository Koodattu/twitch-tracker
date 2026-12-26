"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useId, useState } from "react";
import type { ChannelSuggestion } from "@twitch-tracker/shared";
import { Avatar, StatusPill } from "./ui";

const minimumLength = 2;
const channelHref = (channel: ChannelSuggestion) => `/channels/${encodeURIComponent(channel.login)}`;

export function ChannelSearch({ query = "" }: { query?: string }) {
  const router = useRouter();
  const listId = useId();
  const [value, setValue] = useState(query);
  const [suggestions, setSuggestions] = useState<ChannelSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const term = value.trim();
  const expanded = open && term.length >= minimumLength && suggestions.length > 0;
  const active = expanded ? suggestions[activeIndex] : undefined;

  useEffect(() => {
    // Only typing opens the list, so a page that arrives with a query stays quiet.
    if (!open || term.length < minimumLength) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/channel-suggestions?${new URLSearchParams({ q: term })}`, { signal: controller.signal });
        const channels = response.ok ? (await response.json() as { data: ChannelSuggestion[] }).data : [];
        if (controller.signal.aborted) return;
        setSuggestions(channels);
        setActiveIndex(-1);
      } catch {
        // Pressing Enter still searches when suggestions cannot load.
        if (!controller.signal.aborted) setSuggestions([]);
      }
    }, 120);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, term]);

  function close() {
    setOpen(false);
    setActiveIndex(-1);
  }
  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && expanded) {
      event.preventDefault();
      close();
    } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && suggestions.length > 0 && term.length >= minimumLength) {
      event.preventDefault();
      setOpen(true);
      // Moving past either end returns to the typed text.
      const count = suggestions.length + 1;
      setActiveIndex((index) => (index + 1 + (event.key === "ArrowDown" ? 1 : -1) + count) % count - 1);
    } else if (event.key === "Enter" && active != null) {
      event.preventDefault();
      router.push(channelHref(active));
      close();
    }
  }

  return <form className="channel-search" role="search" action="/channels" method="get" onSubmit={close}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}>
    <input className="search-input" name="q" type="search" value={value} maxLength={100} autoComplete="off" spellCheck={false} aria-label="Search channels" placeholder="Search channels"
      role="combobox" aria-autocomplete="list" aria-expanded={expanded} aria-controls={listId} aria-activedescendant={active == null ? undefined : `${listId}-${activeIndex}`}
      onChange={(event) => { setValue(event.target.value); setOpen(true); }} onKeyDown={onKeyDown} />
    <button type="submit" aria-label="Search"><svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m13 13 4 4" /></svg></button>
    <div className="search-suggestions" id={listId} role="listbox" aria-label="Channels" hidden={!expanded}>
      {suggestions.map((channel, index) => {
        const name = channel.displayName ?? channel.login;
        return <Link key={channel.login} id={`${listId}-${index}`} role="option" aria-selected={index === activeIndex} tabIndex={-1} href={channelHref(channel)} prefetch={false}
          onMouseDown={(event) => event.preventDefault()} onClick={close}>
          <Avatar name={name} src={channel.profileImageUrl} size="small" />
          <span className="search-suggestion-name">{name}</span>
          {channel.isLive ? <StatusPill tone="success">Live</StatusPill> : null}
        </Link>;
      })}
    </div>
  </form>;
}

export function HeaderSearch() {
  const query = useSearchParams().get("q") ?? "";
  const pathname = usePathname();
  // A new page starts with its own search text.
  return <ChannelSearch key={`${pathname}?${query}`} query={pathname === "/channels" ? query : ""} />;
}
