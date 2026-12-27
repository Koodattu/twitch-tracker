"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRef } from "react";
import type { NavigationViewer } from "./navigation";
import { Avatar } from "./ui";

const adminLinks = [
  { href: "/internal/messages", label: "Messages" },
  { href: "/internal/ingestion", label: "Ingestion" },
  { href: "/internal/bot-accounts", label: "Bots" }
];

export function AccountMenu({ viewer }: { viewer: NonNullable<NavigationViewer> }) {
  const pathname = usePathname();
  const menu = useRef<HTMLDivElement>(null);
  const name = viewer.displayName ?? viewer.login ?? "Twitch user";
  const link = ({ href, label }: { href: string; label: string }) =>
    <Link key={href} href={href} prefetch={false} aria-current={pathname === href ? "page" : undefined} onClick={() => menu.current?.hidePopover()}>{label}</Link>;
  return <>
    <button className="account-button" type="button" popoverTarget="account-menu" aria-label={`Account menu for ${name}`}>
      <Avatar name={name} src={viewer.profileImageUrl} size="small" />
      <span className="account-name">{name}</span>
      <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="m2.5 4.5 3.5 3.5 3.5-3.5" /></svg>
    </button>
    <div className="account-menu" id="account-menu" popover="auto" ref={menu}>
      <nav aria-label="Account">
        {link({ href: "/me", label: "My activity" })}
        {viewer.isAdmin ? <><span className="account-menu-heading">Admin</span>{adminLinks.map(link)}</> : null}
      </nav>
      <form action="/api/auth/logout" method="post"><button type="submit">Log out</button></form>
    </div>
  </>;
}
