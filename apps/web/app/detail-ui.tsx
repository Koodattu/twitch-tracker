import Link from "next/link";
import type { ReactNode } from "react";
import type { DetailPage } from "@twitch-tracker/shared";
import { formatCount } from "./format";
import { EmptyState } from "./ui";
import { RetryButton } from "./retry-button";

export function DetailUnavailable({ privateData = false }: { privateData?: boolean }) {
  return <EmptyState title="Details unavailable" description={privateData ? "These records require private access. Check your account or try again later." : "These records could not be loaded. Please try again later."} action={<RetryButton />} />;
}

export function DetailPagination({ page, hasMore, pathname, filters = {} }: { page: number; hasMore: boolean; pathname: string; filters?: Record<string, string> }) {
  const href = (target: number) => `${pathname}?${new URLSearchParams({ ...filters, page: String(target) })}`;
  if (page === 1 && !hasMore) return null;
  return <div className="pagination"><span>Page {formatCount(page)}</span><div className="pagination-actions">
    {page > 1 ? <Link className="button button-secondary button-compact" href={href(page - 1)} prefetch={false}>Newer</Link> : null}
    {hasMore ? <Link className="button button-secondary button-compact" href={href(page + 1)} prefetch={false}>Load older</Link> : null}
  </div></div>;
}

export type Column = string | { number: string };

export function DetailTable<T>({ data, columns, row, label, pathname, filters = {}, privateData = false }: {
  data: DetailPage<T> | null; columns: Column[]; row: (item: T) => ReactNode; label: string;
  pathname: string; filters?: Record<string, string>; privateData?: boolean;
}) {
  if (data == null) return <DetailUnavailable privateData={privateData} />;
  return <>
    {data.items.length === 0 ? <EmptyState title="No records on this page" description="No retained observations are available for this view and page." /> : <div className="table-scroll" role="region" aria-label={label} tabIndex={0}>
      <table className="table table-compact"><thead><tr>{columns.map((column) => typeof column === "string" ? <th scope="col" key={column}>{column}</th> : <th className="number-cell" scope="col" key={column.number}>{column.number}</th>)}</tr></thead><tbody>{data.items.map(row)}</tbody></table>
    </div>}
    <DetailPagination page={data.page} hasMore={data.hasMore} pathname={pathname} filters={filters} />
  </>;
}
