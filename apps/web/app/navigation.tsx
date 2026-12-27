"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense } from "react";
import { ChannelSearch, HeaderSearch } from "./channel-search";
import { AccountMenu } from "./account-menu";

export type NavigationViewer = null | {
  login: string | null;
  displayName: string | null;
  profileImageUrl: string | null;
  isAdmin: boolean;
};

export function AppHeader({ viewer, authConfigured, loading = false }: { viewer: NavigationViewer; authConfigured: boolean; loading?: boolean }) {
  const pathname = usePathname();
  const links = [
    { href: "/live", label: "Live" },
    { href: "/games", label: "Games" },
    { href: "/channels", label: "Channels" },
    { href: "/analytics", label: "Analytics" },
    { href: "/communities", label: "Communities" }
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
            const isActive = pathname.startsWith(link.href) || (link.href === "/live" && pathname.startsWith("/streams/"));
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
            <AccountMenu viewer={viewer} />
          )}
        </div>
      </div>
    </header>
  );
}
