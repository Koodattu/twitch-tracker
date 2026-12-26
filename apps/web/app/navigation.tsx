"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense } from "react";
import { ChannelSearch, HeaderSearch } from "./channel-search";
import { Avatar } from "./ui";

export type NavigationViewer = null | {
  login: string | null;
  displayName: string | null;
  profileImageUrl: string | null;
  isAdmin: boolean;
};

export function AppHeader({ viewer, authConfigured, loading = false }: { viewer: NavigationViewer; authConfigured: boolean; loading?: boolean }) {
  const pathname = usePathname();
  const viewerName = viewer?.displayName ?? viewer?.login ?? "Twitch user";
  const links = [
    { href: "/", label: "Streams" },
    { href: "/channels", label: "Channels" },
    { href: "/communities", label: "Communities" },
    { href: "/me", label: viewer == null ? "My data" : "My activity" },
    ...(viewer?.isAdmin === true
      ? [
          { href: "/internal/messages", label: "Messages" },
          { href: "/internal/ingestion", label: "Ingestion" },
          { href: "/internal/bot-accounts", label: "Bots" }
        ]
      : [])
  ];

  return (
    <header className="topbar">
      <div className="topbar-inner">
        <Link className="brand" href="/" aria-label="Twitch Tracker home">
          <span className="brand-mark" aria-hidden="true"><span /><span /></span>
          <span>Twitch Tracker</span>
        </Link>

        <nav className="nav" aria-label="Primary navigation">
          {links.map((link) => {
            const isActive = link.href === "/" ? pathname === "/" || pathname.startsWith("/streams/") : pathname.startsWith(link.href);
            return (
              <Link className={isActive ? "nav-link nav-link-active" : "nav-link"} href={link.href} key={link.href} aria-current={isActive ? "page" : undefined}>
                {link.label}
              </Link>
            );
          })}
        </nav>

        <Suspense fallback={<ChannelSearch />}><HeaderSearch /></Suspense>

        <div className="account-area">
          {loading ? (
            <span className="account-skeleton" role="status"><span className="sr-only">Loading account</span></span>
          ) : viewer == null ? (
            authConfigured ? (
              <a className="button button-secondary" href="/api/auth/twitch/start" aria-label="Log in with Twitch">Log in</a>
            ) : null
          ) : (
            <Link className="account-link" href="/me" aria-label={`Open account for ${viewerName}`}>
              <Avatar name={viewerName} src={viewer.profileImageUrl} size="small" />
              <span className="account-name">{viewerName}</span>
            </Link>
          )}
        </div>
      </div>
    </header>
  );
}
