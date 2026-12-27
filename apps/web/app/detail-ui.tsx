import Link from "next/link";
import type { ReactNode } from "react";
import type { DetailPage } from "@twitch-tracker/shared";
import { formatCount } from "./format";
import { EmptyState } from "./ui";
import { RetryButton } from "./retry-button";

export function DetailUnavailable({ privateData = false }: { privateData?: boolean }) {
  return <EmptyState title="This could not be loaded" description={privateData ? "Log in with an account that has access, then try again." : "Try again in a moment."} action={<RetryButton />} />;
}

export function DetailPagination({ page, hasMore, pathname, filters = {}, hash }: { page: number; hasMore: boolean; pathname: string; filters?: Record<string, string>; hash?: string }) {
  const href = (target: number) => `${pathname}?${new URLSearchParams({ ...filters, page: String(target) })}${hash == null ? "" : `#${hash}`}`;
  if (page === 1 && !hasMore) return null;
  return <div className="pagination"><span>Page {formatCount(page)}</span><div className="pagination-actions">
    {page > 1 ? <Link className="button button-secondary button-compact" href={href(page - 1)} prefetch={false}>Newer</Link> : null}
    {hasMore ? <Link className="button button-secondary button-compact" href={href(page + 1)} prefetch={false}>Older</Link> : null}
  </div></div>;
}

export type Column = string | { number: string };

export function DetailTable<T>({ data, columns, row, label, pathname, filters = {}, privateData = false }: {
  data: DetailPage<T> | null; columns: Column[]; row: (item: T) => ReactNode; label: string;
  pathname: string; filters?: Record<string, string>; privateData?: boolean;
}) {
  if (data == null) return <DetailUnavailable privateData={privateData} />;
  return <>
    {data.items.length === 0 ? <EmptyState title="Nothing to show" /> : <div className="table-scroll" role="region" aria-label={label} tabIndex={0}>
      <table className="table table-compact"><thead><tr>{columns.map((column) => typeof column === "string" ? <th scope="col" key={column}>{column}</th> : <th className="number-cell" scope="col" key={column.number}>{column.number}</th>)}</tr></thead><tbody>{data.items.map(row)}</tbody></table>
    </div>}
    <DetailPagination page={data.page} hasMore={data.hasMore} pathname={pathname} filters={filters} />
  </>;
}
