"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import type { CategoryRef } from "@twitch-tracker/shared";

export function GameSelect({ games, selected }: { games: CategoryRef[]; selected: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return <label className="game-select" aria-busy={pending}>Game
    <select value={selected} onChange={(event) => {
      const id = event.target.value;
      startTransition(() => router.push(id === "" ? "/analytics" : `/analytics?${new URLSearchParams({ game: id })}`, { scroll: false }));
    }}>
      <option value="">All streams</option>
      {games.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
    </select>
  </label>;
}
