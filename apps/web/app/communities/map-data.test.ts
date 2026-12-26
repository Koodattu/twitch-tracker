import { describe, expect, it } from "vitest";
import type { CommunityMap } from "@twitch-tracker/shared";
import { packCommunityMap, unpackCommunityMap } from "./map-data";

describe("Community map transfer format", () => {
  it("restores the same channels and connections", () => {
    const node = (id: string) => ({ id, chatters: 10, community: null, x: 1, y: 2, login: id, displayName: null, profileImageUrl: null });
    const map: CommunityMap = {
      recipe: "test", windowStart: "2026-10-01T00:00:00.000Z", windowEnd: "2026-11-30T00:00:00.000Z", generatedAt: "2026-11-30T03:00:00.000Z",
      coverage: { firstObservedAt: null, lastObservedAt: null, messages: 0, missingSession: 0, unknownSource: 0, relayedMessages: 0, qualifyingMemberships: 0 },
      graph: { nodes: ["30", "10", "20"].map(node), edges: [{ source: "20", target: "30", shared: 7, score: 0.25 }, { source: "10", target: "20", shared: 5, score: 1 }] }
    };
    expect(unpackCommunityMap(packCommunityMap(map))).toEqual(map);
  });
});
