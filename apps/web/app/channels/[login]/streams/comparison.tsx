import Link from "next/link";
import type { ChannelSession, StreamOverview } from "@twitch-tracker/shared";
import { getApiData, getPublicApiInit } from "../../../api-client";
import { channelStreamHref } from "../../../channel-return";
import { DetailUnavailable } from "../../../detail-ui";
import { formatCount, formatDateTime, formatDuration } from "../../../format";
import type { ChannelSearch } from "../channel-view";

export function StreamComparison({ sessions, search, returnTo }: {
  sessions: ChannelSession[]; search: ChannelSearch; returnTo: string;
}) {
  if (sessions.length < 2) return null;
  const [path, query] = returnTo.split("?");
  const first = sessions.find(item => item.twitchStreamId === search.first);
  const second = sessions.find(item => item.twitchStreamId === search.second);
  const requested = search.first != null || search.second != null;
  return <details className="stream-compare" open={requested}>
    <summary>Compare two streams</summary>
    <form action={path} method="get">
      {[...new URLSearchParams(query)].map(([key, value]) => <input type="hidden" name={key} value={value} key={key} />)}
      {(["first", "second"] as const).map((field, index) => <label key={field}>
        {index === 0 ? "Stream" : "Compare with"}
        <select name={field} defaultValue={(index === 0 ? first : second)?.twitchStreamId ?? sessions[index]!.twitchStreamId}>
          {sessions.map(item => <option key={item.twitchStreamId} value={item.twitchStreamId}>
            {formatDateTime(item.startedAt)} · {item.latestTitle ?? "Untitled stream"}
          </option>)}
        </select>
      </label>)}
      <button className="button" type="submit">Compare</button>
    </form>
    {!requested ? null : first == null || second == null || first === second
      ? <p role="status">Choose two different streams from this page.</p>
      : <ComparisonTable pair={[first, second]} returnTo={returnTo} />}
  </details>;
}

async function ComparisonTable({ pair, returnTo }: { pair: ChannelSession[]; returnTo: string }) {
  const init = { ...await getPublicApiInit(), cache: "no-store" as const };
  const reports = await Promise.all(pair.map(item =>
    getApiData<StreamOverview>(`/api/streams/${encodeURIComponent(item.twitchStreamId)}/overview`, init)));
  if (reports.some(report => report == null)) return <DetailUnavailable />;
  const metrics = [
    ["Average viewers", "viewerCountAvg"], ["Peak viewers", "viewerCountMax"],
    ["Messages captured", "messageCount"], ["Peak active chatters", "activeChatterCountMax"]
  ] as const;
  return <table>
    <thead><tr><th scope="col">Stream</th>{pair.map(item => <th key={item.twitchStreamId} scope="col">
      <Link href={channelStreamHref(item.twitchStreamId, returnTo)} prefetch={false}>{formatDateTime(item.startedAt)}</Link>
    </th>)}</tr></thead>
    <tbody>
      <tr><th scope="row">Duration</th>{pair.map(item => <td key={item.twitchStreamId}>
        {formatDuration((Date.parse(item.endedAt ?? item.lastSeenLiveAt) - Date.parse(item.startedAt)) / 1000)}
        {item.endedAt == null ? " observed" : ""}
      </td>)}</tr>
      {metrics.map(([label, key]) => <tr key={key}><th scope="row">{label}</th>
        {reports.map((report, index) => <td key={pair[index]!.twitchStreamId}>{formatCount(report?.points.length ? report.totals[key] : null)}</td>)}
      </tr>)}
    </tbody>
  </table>;
}
