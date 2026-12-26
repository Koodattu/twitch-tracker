"use client";

import { usePathname, useSearchParams } from "next/navigation";

export function ChannelSearch({ query = "" }: { query?: string }) {
  return <form className="channel-search" role="search" action="/channels" method="get">
    <input className="search-input" name="q" type="search" defaultValue={query} key={query} maxLength={100} aria-label="Search channels" placeholder="Search channels" />
    <button type="submit" aria-label="Search"><svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m13 13 4 4" /></svg></button>
  </form>;
}

export function HeaderSearch() {
  const query = useSearchParams().get("q") ?? "";
  return <ChannelSearch query={usePathname() === "/channels" ? query : ""} />;
}
