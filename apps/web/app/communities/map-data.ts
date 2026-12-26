import type { CommunityMap } from "@twitch-tracker/shared";

export type MapNode = CommunityMap["graph"]["nodes"][number];
export type MapConnection = CommunityMap["graph"]["edges"][number] & { node: MapNode };
export const participants = (node: MapNode) => node.participants ?? node.chatters;
export const channelName = (node: MapNode) => node.displayName ?? node.login ?? "Unnamed channel";
export function communityColor(id: string | null) {
  if (id == null) return "#a7a1b4";
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 78% 68%)`;
}

export function connectionCounts(map: CommunityMap) {
  const counts = new Map(map.graph.nodes.map(node => [node.id, 0]));
  for (const edge of map.graph.edges) {
    counts.set(edge.source, (counts.get(edge.source) ?? 0) + 1);
    counts.set(edge.target, (counts.get(edge.target) ?? 0) + 1);
  }
  return counts;
}

/** Connections as [source index, target index, shared people, score], a quarter of their size as objects. */
export type PackedCommunityMap = Omit<CommunityMap, "graph"> & {
  nodes: MapNode[];
  connections: Array<[source: number, target: number, shared: number, score: number]>;
};

export function packCommunityMap({ graph, ...map }: CommunityMap): PackedCommunityMap {
  const indexes = new Map(graph.nodes.map((node, index) => [node.id, index]));
  return { ...map, nodes: graph.nodes,
    connections: graph.edges.map((edge) => [indexes.get(edge.source)!, indexes.get(edge.target)!, edge.shared, edge.score]) };
}

export function unpackCommunityMap({ nodes, connections, ...map }: PackedCommunityMap): CommunityMap {
  return { ...map, graph: { nodes, edges: connections.map(([source, target, shared, score]) =>
    ({ source: nodes[source]!.id, target: nodes[target]!.id, shared, score })) } };
}
