import Link from "next/link";
import { CategoryArt, gameHref } from "./category-art";
import { formatCount } from "./format";

export type GameCard = { id: string; name: string; viewers: number | null; channels: number };

export function GameGrid({ games, channelsLabel, compact = false }: { games: GameCard[]; channelsLabel: string; compact?: boolean }) {
  return <ul className={compact ? "game-grid game-grid-compact" : "game-grid"}>{games.map((game) => <li key={game.id}>
    <Link href={gameHref(game.id)} prefetch={false}>
      <CategoryArt id={game.id} size="large" />
      <strong title={game.name}>{game.name}</strong>
      <span>{formatCount(game.viewers)} viewers</span>
      <small>{formatCount(game.channels)} {channelsLabel}</small>
    </Link>
  </li>)}</ul>;
}
