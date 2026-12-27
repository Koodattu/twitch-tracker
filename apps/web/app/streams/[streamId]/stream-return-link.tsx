"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { readChannelReturn } from "../../channel-return";

export function StreamReturnLink({ login, name }: { login: string | null; name: string }) {
  const values = useSearchParams().getAll("returnTo");
  const destination = readChannelReturn(values.length === 1 ? values[0] : undefined);
  return destination == null || destination.login.toLowerCase() !== login?.toLowerCase()
    ? <Link href="/live">Live streams</Link>
    : <Link href={destination.href} prefetch={false}>{name}</Link>;
}
