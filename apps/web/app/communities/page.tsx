import type { Metadata } from "next";
import type { CommunityMap } from "@twitch-tracker/shared";
import { getApiData, getViewer } from "../api-client";
import { EmptyState } from "../ui";
import { RetryButton } from "../retry-button";
import { CommunityExplorer } from "./community-explorer";
import { packCommunityMap } from "./map-data";

export const metadata: Metadata = { title: "Finnish chat communities" };

export default async function CommunitiesPage() {
  const [map, viewer] = await Promise.all([
    getApiData<CommunityMap>("/api/communities", { cache: "no-store" }),
    getViewer()
  ]);
  return <section className="community-stage" aria-label="Chat communities">
    {map == null ? <div className="community-empty community-glass"><h1>Chat communities</h1><EmptyState title="Community map unavailable" description="The map could not be loaded. Try again to reconnect." action={<RetryButton />} /></div>
      : <CommunityExplorer packed={packCommunityMap(map)} canLookupChatter={viewer?.user?.isAdmin === true} />}
  </section>;
}
