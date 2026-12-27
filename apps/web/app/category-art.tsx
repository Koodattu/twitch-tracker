import Link from "next/link";
import { StreamThumbnail } from "./stream-thumbnail";

/** Decorative: the category name always stands next to it. */
export function CategoryArt({ id, size = "small" }: { id: string | null | undefined; size?: "small" | "large" }) {
  return <span className={`category-art category-art-${size}`} aria-hidden="true">
    <StreamThumbnail src={id == null || id === "" ? null : `/api/categories/${encodeURIComponent(id)}/art${size === "large" ? "?size=large" : ""}`} />
  </span>;
}

export const gameHref = (id: string) => `/games/${encodeURIComponent(id)}`;

/** Art and name together, leading to the game when it is known. */
export function CategoryLink({ category }: { category: { id: string | null; name: string | null } | null }) {
  if (category?.name == null) return null;
  const content = <><CategoryArt id={category.id} /><span>{category.name}</span></>;
  return category.id == null || category.id === "" ? <span className="category-link">{content}</span>
    : <Link className="category-link" href={gameHref(category.id)} prefetch={false}>{content}</Link>;
}
