"use client";

import { memo, startTransition, useCallback, useEffect, useMemo, useOptimistic, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { useSearchParams } from "next/navigation";
import { communityNodeRadius, type CommunityMap, type CommunityChatterActivity } from "@twitch-tracker/shared";
import { formatCount, formatDateTime, formatDay } from "../format";
import { EmptyState } from "../ui";
import { channelView, fitCommunityView, locateChannel, transformCamera, type MapView } from "./map-camera";
import { layoutMapLabels, visibleMapLabels } from "./map-labels";
import { summarizeCommunityCategories } from "./map-categories";
import { channelName as name, communityColor as color, participants, connectionCounts, unpackCommunityMap, type MapNode, type PackedCommunityMap } from "./map-data";
import { communityArea } from "./map-areas";
import { ChannelDetails } from "./channel-details";
import { ChatterLookup } from "./chatter-lookup";

const nodeRadius = (node: MapNode) => communityNodeRadius(participants(node));
type CategoryArea = { id: string; title: string; x: number; y: number; radius: number };

type Panel = "search" | "options" | "lookup" | "help";

function channelAt(target: EventTarget | null) {
  const element = target instanceof Element ? target.closest("[data-channel], [data-label-channel]") : null;
  return element?.getAttribute("data-channel") ?? element?.getAttribute("data-label-channel") ?? null;
}

// Connections do not use screen-sized CSS properties and need no work on hover or zoom.
const MapConnections = memo(function MapConnections({ map, selected, dimmed }: {
  map: CommunityMap; selected: string | null; dimmed: Set<string>;
}) {
  const byId = new Map(map.graph.nodes.map((node) => [node.id, node]));
  return <g aria-hidden="true" data-community-connections>{map.graph.edges.map((edge) => {
    const a = byId.get(edge.source)!, b = byId.get(edge.target)!;
    const highlighted = selected != null && (edge.source === selected || edge.target === selected);
    return <line key={`${edge.source}-${edge.target}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y}
      stroke={color(highlighted ? byId.get(selected!)!.community : a.community)}
      strokeOpacity={highlighted ? 0.75 : dimmed.has(a.id) || dimmed.has(b.id) ? 0.025 : 0.16}
      strokeWidth={highlighted ? 1.2 + edge.score * 1.5 : 0.35 + edge.score} />;
  })}</g>;
});

const MapArtwork = memo(function MapArtwork({ map, selected, dimmed, highlighted }: {
  map: CommunityMap; selected: string | null; dimmed: Set<string>; highlighted: Set<string> | null;
}) {
  return <>
    {map.graph.nodes.map((node) => {
      const emphasized = node.id === selected;
      const chatterMatch = highlighted?.has(node.id) === true;
      const radius = nodeRadius(node);
      // Fade the shapes without creating a separate opacity group for every channel.
      const opacity = dimmed.has(node.id) ? 0.16 : 1;
      return <g key={node.id} data-channel={node.id} data-chatter-match={chatterMatch || undefined} className="community-node" style={{ "--community-node-radius": `${radius}px` } as CSSProperties} role="button" tabIndex={node.id === selected ? 0 : -1}
        aria-label={`${name(node)}, ${formatCount(participants(node))} people observed in chat`} aria-pressed={node.id === selected}>
        <title>{name(node)}</title>
        <circle className="community-node-hit" cx={node.x} cy={node.y} r={radius + 7} fill="transparent" />
        {(emphasized || chatterMatch) && <circle className="community-node-halo" cx={node.x} cy={node.y} r={radius + 5} fill="none" stroke={chatterMatch ? "#fff" : color(node.community)} strokeOpacity={(chatterMatch ? 1 : 0.6) * opacity} />}
        <circle className="community-node-dot" cx={node.x} cy={node.y} r={radius} fill={color(node.community)} fillOpacity={opacity} stroke={emphasized ? "#fff" : "none"} strokeOpacity={opacity} strokeWidth={1.5} />
      </g>;
    })}
  </>;
});

const MapLabels = memo(function MapLabels({ map, nodes, matches, selected, view, width, height, highlighted, areas }: {
  map: CommunityMap; nodes: MapNode[]; matches: MapNode[]; selected: string | null;
  view: MapView; width: number; height: number; highlighted: Set<string> | null; areas: CategoryArea[];
}) {
  const [textWidths, setTextWidths] = useState(new Map<string, number>());
  const layer = useRef<SVGGElement>(null);
  useEffect(() => {
    const context = document.createElement("canvas").getContext("2d");
    if (context == null || layer.current == null) return;
    context.font = `650 12px ${getComputedStyle(layer.current).fontFamily}`;
    const widths = new Map(map.graph.nodes.map((node) => [node.id, context.measureText(name(node)).width]));
    context.font = `650 13px ${getComputedStyle(layer.current).fontFamily}`;
    for (const area of areas) widths.set(`area:${area.id}`, context.measureText(area.title).width);
    setTextWidths(widths);
  }, [map, areas]);
  // Panning changes only the clipping rectangle. Keep collision priorities and
  // measured widths stable until scale, visibility or selection actually changes.
  const unit = view.size / Math.max(1, Math.min(width, height));
  const { placed, byId, areaById } = useMemo(() => {
    const neighbors = new Set(map.graph.edges.filter(edge => edge.source === selected || edge.target === selected)
      .flatMap(edge => [edge.source, edge.target]));
    const matching = new Set(matches.map(node => node.id));
    const candidates = nodes.filter(node => matching.has(node.id) || node.id === selected);
    const placed = layoutMapLabels([...candidates.map(node => ({ id: node.id, x: node.x, y: node.y,
      radius: nodeRadius(node), width: textWidths.get(node.id) ?? name(node).length * 7.2,
      audience: participants(node), priority: node.id === selected ? 5 : neighbors.has(node.id) || highlighted?.has(node.id) ? 2 : 1 })),
      ...areas.map(area => ({ id: `area:${area.id}`, x: area.x, y: area.y - area.radius, radius: 0,
        width: textWidths.get(`area:${area.id}`) ?? area.title.length * 8, audience: 0, priority: 4 }))], unit);
    return { placed, byId: new Map(candidates.map(node => [node.id, node])),
      areaById: new Map(areas.map(area => [`area:${area.id}`, area])) };
  }, [map, nodes, matches, selected, highlighted, areas, textWidths, unit]);
  const labels = visibleMapLabels(placed, view, width, height);
  return <g ref={layer} aria-hidden="true" style={{ "--community-unit": `${unit}px`, "--community-label-size": `${unit * 12}px` } as CSSProperties}>{labels.map(({ id, x, y }) => {
    const area = areaById.get(id);
    return area != null ? <text key={id} x={x} y={y} textAnchor="middle" className="community-area-label">{area.title}</text>
      : <text key={id} data-label-channel={id} x={x} y={y} textAnchor="middle" className="community-node-label"
        opacity={highlighted != null && !highlighted.has(id) && id !== selected ? 0.28 : 1}>{name(byId.get(id)!)}</text>;
  })}</g>;
});

const subscribeToNothing = () => () => {};

export function CommunityExplorer({ packed, canLookupChatter = false }: { packed: PackedCommunityMap; canLookupChatter?: boolean }) {
  const map = useMemo(() => unpackCommunityMap(packed), [packed]);
  // The drawing is several megabytes as HTML and does nothing without
  // JavaScript, so the browser draws it from the data it already receives.
  const inBrowser = useSyncExternalStore(subscribeToNothing, () => true, () => false);
  const params = useSearchParams();
  const [requested, showSelection] = useOptimistic(params.getAll("channel"));
  const byId = useMemo(() => new Map(map.graph.nodes.map((node) => [node.id, node])), [map]);
  const selected = requested.length === 1 && byId.has(requested[0]!) ? requested[0]! : null;
  const selectedNode = selected == null ? null : byId.get(selected)!;
  const thresholds = map.coverage.thresholds ?? { channelPeople: 10, sharedPeople: 5 };
  const degrees = useMemo(() => connectionCounts(map), [map]);
  const hasDenseChannels = [...degrees.values()].some(degree => degree >= 3);
  const [hideSparse, setHideSparse] = useState(hasDenseChannels);
  const [showConnections, setShowConnections] = useState(true);
  const [showAreas, setShowAreas] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  const searchOpen = panel === "search", optionsOpen = panel === "options";
  const lookupOpen = panel === "lookup", helpOpen = panel === "help";
  const [connectionSort, setConnectionSort] = useState("shared");
  const [chatter, setChatter] = useState<CommunityChatterActivity | null>(null);
  const highlighted = useMemo(() => chatter == null || chatter.channels.length === 0 ? null : new Set(chatter.channels.map(channel => channel.channelId)), [chatter]);
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("all");
  const [page, setPage] = useState(0);
  const results = useRef<HTMLDivElement>(null);
  useEffect(() => { results.current?.scrollTo(0, 0); }, [page, group, query]);
  const hasConnectedChannels = map.graph.nodes.some((node) => node.community != null);
  const [hideUnconnected, setHideUnconnected] = useState(hasConnectedChannels);
  const sparseCount = [...degrees.values()].filter(degree => degree > 0 && degree < 3).length;
  const connections = useMemo(() => selected == null ? [] : map.graph.edges.filter((edge) => edge.source === selected || edge.target === selected)
    .map((edge) => ({ ...edge, node: byId.get(edge.source === selected ? edge.target : edge.source)! })), [map, selected, byId]);
  const directory = useMemo(() => map.graph.nodes
    .map(node => ({ node, text: `${name(node)} ${node.login ?? ""}`.toLowerCase() }))
    .sort((a, b) => participants(b.node) - participants(a.node) || name(a.node).localeCompare(name(b.node))), [map]);
  const term = searchOpen ? query.trim().toLowerCase() : "";
  const matches = useMemo(() => directory.filter(({ node, text }) =>
    (group === "all" || (node.community ?? "ungrouped") === group) && text.includes(term))
    .map(({ node }) => node), [directory, group, term]);
  const visibleMap = useMemo(() => {
    const revealed = new Set([selected, ...highlighted ?? [], ...connections.map(connection => connection.node.id)]);
    if (group !== "all" || term !== "") for (const node of matches) revealed.add(node.id);
    const nodes = map.graph.nodes.filter(node => revealed.has(node.id)
      || ((!hideUnconnected || (degrees.get(node.id) ?? 0) > 0) && (!hideSparse || (degrees.get(node.id) ?? 0) === 0 || (degrees.get(node.id) ?? 0) >= 3)));
    const visible = new Set(nodes.map(node => node.id));
    return { ...map, graph: { nodes, edges: map.graph.edges.filter(edge => visible.has(edge.source) && visible.has(edge.target)) } };
  }, [map, selected, highlighted, connections, group, term, matches, hideUnconnected, hideSparse, degrees]);
  const dimmed = useMemo(() => {
    const matching = new Set(matches.map(node => node.id));
    const neighbors = new Set(connections.map(connection => connection.node.id));
    return new Set(visibleMap.graph.nodes.filter(node => node.id !== selected && (!matching.has(node.id) || (highlighted != null
      ? !highlighted.has(node.id)
      : selected != null && !neighbors.has(node.id)))).map(node => node.id));
  }, [visibleMap, matches, connections, highlighted, selected]);
  const connectedView = useMemo(() => fitCommunityView(map.graph.nodes.filter((node) => node.community != null)), [map]);
  const allView = useMemo(() => fitCommunityView(map.graph.nodes), [map]);
  const homeView = hideUnconnected ? connectedView : allView;
  const [mapSize, setMapSize] = useState({ width: 1000, height: 1000 });
  // A shared URL sets the starting position once. Selection is independent of
  // the camera so closing a panel can never implicitly fit the entire map.
  const [linkedNode] = useState(selectedNode);
  const [camera, setView] = useState<MapView | null>(null);
  const [opposite, setOpposite] = useState(false);
  const initialView = useMemo(() => linkedNode == null ? homeView : locateChannel(linkedNode, 650, mapSize), [linkedNode, homeView, mapSize]);
  const view = camera ?? initialView;
  const move = useCallback((update: (current: MapView) => MapView) => {
    setView(current => update(current ?? initialView));
  }, [initialView]);
  const mapSide = Math.max(1, Math.min(mapSize.width, mapSize.height));
  const unconnectedCount = map.graph.nodes.filter((node) => node.community == null).length;
  const svg = useRef<SVGSVGElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const drag = useRef<{ x: number; y: number; moved: boolean; id: string | null } | null>(null);
  const communities = useMemo(() => {
    const result = new Map<string, MapNode[]>();
    for (const node of map.graph.nodes) if (node.community != null) {
      if (!result.has(node.community)) result.set(node.community, []);
      result.get(node.community)!.push(node);
    }
    return [...result].map(([id, nodes]) => ({ id, nodes: nodes.sort((a, b) => participants(b) - participants(a) || name(a).localeCompare(name(b))) }))
      .sort((a, b) => b.nodes.length - a.nodes.length || a.id.localeCompare(b.id));
  }, [map]);
  const labels = useMemo(() => new Map(communities.map((item) => [item.id, item.nodes.slice(0, 2).map(name).join(" / ")])), [communities]);
  const categorySummaries = useMemo(() => new Map(communities.map((item) => [item.id, summarizeCommunityCategories(item.nodes)])), [communities]);
  const areas = useMemo(() => showAreas ? communities.filter(community => group === "all" || group === community.id).flatMap(community => {
    const area = communityArea(community.nodes, map.graph.edges);
    return area == null ? [] : [{ ...area, id: community.id, title: summarizeCommunityCategories(area.nodes)?.title ?? "Category unknown" }];
  }) : [], [showAreas, communities, map.graph.edges, group]);
  const navigate = useCallback((id: string | null, next: MapView, flip = false) => {
    const url = new URL(window.location.href);
    url.searchParams.delete("channel");
    if (id != null) url.searchParams.set("channel", id);
    if (url.href !== window.location.href) {
      // Store positions in browser history only. Shared links still contain just the channel.
      window.history.replaceState({ ...window.history.state, communityView: view, opposite }, "");
      // Show the panel in the same frame as the map, while Next updates the URL.
      startTransition(() => {
        showSelection(url.searchParams.getAll("channel"));
        window.history.pushState({ communityView: next, opposite: flip }, "", url);
      });
    }
    setView(next);
    setOpposite(flip);
    setPanel(null);
    svg.current?.focus({ preventScroll: true });
  }, [opposite, showSelection, view]);
  useEffect(() => {
    const restore = (event: PopStateEvent) => {
      if (event.state?.communityView == null) return;
      setView(event.state.communityView);
      setOpposite(event.state.opposite === true);
      setPanel(null);
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  useEffect(() => {
    if (camera == null) return;
    const href = window.location.href;
    const timer = window.setTimeout(() => {
      if (window.location.href !== href) return;
      window.history.replaceState({ ...window.history.state, communityView: camera, opposite }, "");
    }, 150);
    return () => window.clearTimeout(timer);
  }, [camera, opposite]);
  const dismiss = useCallback(() => {
    if (panel != null) {
      setPanel(null);
      svg.current?.focus({ preventScroll: true });
    } else if (requested.length > 0) navigate(null, view);
  }, [panel, requested.length, navigate, view]);
  useEffect(() => {
    if (panel == null && requested.length === 0) return;
    // Shared links open with focus on the document, outside the explorer.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      dismiss();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [dismiss, panel, requested.length]);
  const select = (node: MapNode, source: "map" | "search" | "connection" = "map", flip = false) => {
    if (source === "map" && selected === node.id) { navigate(null, view); return; }
    navigate(node.id, channelView(view, node, mapSize, source), flip);
    if (source !== "connection") { setQuery(""); setPage(0); }
  };
  const zoom = (factor: number) => move((current) => {
    const bounds = svg.current?.getBoundingClientRect();
    if (bounds == null) return current;
    const center = { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    return transformCamera(current, bounds, center, center, factor, homeView.size * 2);
  });
  const reset = () => {
    navigate(null, hasConnectedChannels ? connectedView : allView);
    setQuery(""); setGroup("all"); setPage(0);
    setHideUnconnected(hasConnectedChannels); setHideSparse(hasDenseChannels); setChatter(null);
  };
  useEffect(() => {
    const element = svg.current;
    if (element == null) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const bounds = element.getBoundingClientRect();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1);
      const cursor = { x: event.clientX, y: event.clientY };
      move((current) => transformCamera(current, bounds, cursor, cursor, Math.exp(Math.max(-120, Math.min(120, delta)) * 0.0025), homeView.size * 2));
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [homeView.size, move]);
  useEffect(() => {
    const element = svg.current;
    if (element == null) return;
    const resize = new ResizeObserver(([entry]) => {
      if (entry != null) setMapSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    resize.observe(element);
    return () => resize.disconnect();
  }, []);
  const reportingEnd = new Date(new Date(map.windowEnd).getTime() - 1).toISOString().slice(0, 10);
  const reportingDays = Math.round((Date.parse(map.windowEnd) - Date.parse(map.windowStart)) / 86_400_000);

  return <div className="community-explorer" data-search-open={panel != null} data-opposite={opposite}>
    <svg className="community-canvas" ref={svg} viewBox={`${view.x} ${view.y} ${view.size} ${view.size}`} tabIndex={0}
      aria-label={selectedNode == null ? "Finnish channel community map" : `Community map, ${name(selectedNode)} selected`}
      aria-describedby="community-gesture-help"
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            const id = channelAt(event.target);
            if (id != null) select(byId.get(id)!);
          }
          return;
        }
        const steps: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
        const step = steps[event.key];
        if (step != null) { event.preventDefault(); move((current) => ({ ...current, x: current.x + step[0] * current.size * 0.1, y: current.y + step[1] * current.size * 0.1 })); }
        else if (["+", "=", "-", "Home", "/"].includes(event.key)) {
          event.preventDefault();
          if (event.key === "Home") reset();
          else if (event.key === "/") search.current?.focus();
          else zoom(event.key === "-" ? 1.25 : 0.8);
        }
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        svg.current?.focus({ preventScroll: true });
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (pointers.current.size === 1) drag.current = { x: event.clientX, y: event.clientY, moved: false,
          // Touch browsers can retarget an empty tap to a nearby label.
          id: channelAt(document.elementFromPoint(event.clientX, event.clientY)) };
        else if (drag.current != null) drag.current.moved = true;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!pointers.current.has(event.pointerId)) return;
        const before = [...pointers.current.values()];
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        const after = [...pointers.current.values()];
        const gesture = drag.current;
        if (gesture == null) return;
        if (!gesture.moved) {
          if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) <= 6) return;
          gesture.moved = true;
          before[0] = gesture;
        }
        const center = (points: Array<{ x: number; y: number }>) => ({ x: points.reduce((sum, point) => sum + point.x, 0) / points.length, y: points.reduce((sum, point) => sum + point.y, 0) / points.length });
        const distance = (points: Array<{ x: number; y: number }>) => points.length < 2 ? 1 : Math.max(1, Math.hypot(points[0]!.x - points[1]!.x, points[0]!.y - points[1]!.y));
        const bounds = event.currentTarget.getBoundingClientRect();
        move((current) => transformCamera(current, bounds, center(before), center(after), distance(before) / distance(after), homeView.size * 2));
      }}
      onPointerUp={(event) => {
        pointers.current.delete(event.pointerId);
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        if (pointers.current.size > 0) return;
        const gesture = drag.current; drag.current = null;
        if (gesture == null || gesture.moved || Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 6) return;
        const node = gesture.id == null ? null : byId.get(gesture.id);
        if (node == null) { dismiss(); return; }
        const rect = event.currentTarget.getBoundingClientRect();
        const flip = rect.height <= 480 && rect.width > rect.height
          ? gesture.x - rect.left > rect.width / 2
          : rect.width <= 760 ? gesture.y - rect.top > rect.height / 2 : gesture.x - rect.left > rect.width - 400;
        select(node, "map", flip);
      }} onLostPointerCapture={event => {
        if (pointers.current.delete(event.pointerId)) drag.current = null;
      }} onPointerCancel={() => { pointers.current.clear(); drag.current = null; }}>
      {showAreas && <g className="community-areas" aria-hidden="true">{areas.map(area =>
        <circle key={area.id} cx={area.x} cy={area.y} r={area.radius} fill={color(area.id)} fillOpacity={0.045} stroke={color(area.id)} strokeOpacity={0.4} vectorEffect="non-scaling-stroke" />
      )}</g>}
      {inBrowser && <>
        {showConnections && <MapConnections map={visibleMap} selected={selected} dimmed={dimmed} />}
        <g style={{ "--community-unit": `${view.size / mapSide}px` } as CSSProperties}>
          <MapArtwork map={visibleMap} selected={selected} dimmed={dimmed} highlighted={highlighted} />
        </g>
        <MapLabels map={map} nodes={visibleMap.graph.nodes} matches={matches} selected={selected} view={view} highlighted={highlighted} areas={areas}
          width={mapSize.width} height={mapSize.height} />
      </>}
    </svg>

    <div className="community-heading"><h1>Chat communities</h1>
      <p>{formatCount(visibleMap.graph.nodes.length)} of {formatCount(map.graph.nodes.length)} channels shown <span>·</span> {formatCount(communities.length)} {communities.length === 1 ? "community" : "communities"}</p></div>
    <div className="community-date"><strong>{reportingDays}-day map</strong><span>Updated {formatDateTime(map.generatedAt)}</span></div>

    {map.graph.nodes.length === 0 ? <div className="community-empty community-glass"><EmptyState title="Not enough recorded chat activity" description="No channels meet the activity threshold for this reporting window yet." /></div> :
      <section className="community-search community-glass" aria-label="Find a channel">
        <div className="community-search-bar"><span aria-hidden="true">⌕</span>
          <input ref={search} id="community-search" type="search" placeholder="Find on the map…" aria-label="Search channels" value={query}
            aria-controls={searchOpen ? "community-search-results" : undefined}
            onFocus={() => setPanel("search")} onClick={() => setPanel("search")}
            onChange={(event) => { setQuery(event.target.value); setPage(0); setPanel("search"); }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter" && matches[page * 8] != null) {
                event.preventDefault();
                select(matches[page * 8]!, "search");
              } else if (event.key === "ArrowDown" && matches.length > 0) {
                event.preventDefault();
                results.current?.querySelector<HTMLButtonElement>("li button")?.focus();
              }
            }} />
          <button className="community-icon-button" aria-label={searchOpen ? "Collapse channel search" : "Browse channels"} aria-expanded={searchOpen} aria-controls="community-search-results"
            onClick={() => { setPanel(searchOpen ? null : "search"); }}>{searchOpen ? "−" : "+"}</button>
        </div>
        <div className="community-search-tools"><button className="community-text-button" aria-expanded={optionsOpen} aria-controls="community-options" onClick={() => { setPanel(optionsOpen ? null : "options"); }}>Map options</button>
          {canLookupChatter && <button className="community-text-button" aria-expanded={lookupOpen} aria-controls="community-chatter-lookup" onClick={() => {
            setPanel(lookupOpen ? null : "lookup");
            if (!lookupOpen) { setQuery(""); setGroup("all"); setPage(0); }
          }}>Find a chatter</button>}</div>
        {optionsOpen && <section id="community-options" className="community-options" aria-label="Map options">
          <label><input type="checkbox" checked={showConnections} onChange={event => setShowConnections(event.target.checked)} />Show connection lines</label>
          <label><input type="checkbox" checked={showAreas} onChange={event => setShowAreas(event.target.checked)} />Show community category areas</label>
          <p>Circles mark compact, well-connected cores, leaving out sparse channels and distant branches. Labels describe recorded streaming categories in these cores, not why people watch.</p>
          {sparseCount > 0 && <label><input type="checkbox" checked={hideSparse} onChange={event => setHideSparse(event.target.checked)} />Hide sparse channels ({formatCount(sparseCount)})</label>}
          {sparseCount > 0 && <p>Sparse means one or two connections on this map. These channels still belong to communities. Searches, chosen communities and connections to the selected channel stay visible.</p>}
        {unconnectedCount > 0 && <label><input type="checkbox" checked={hideUnconnected}
          onChange={(event) => {
            setView(view);
            setHideUnconnected(event.target.checked);
            if (event.target.checked && selectedNode?.community === null) {
              navigate(null, view);
              setPanel("options");
            }
          }} />
          Hide unconnected channels ({formatCount(unconnectedCount)})</label>}
        </section>}
        {lookupOpen && canLookupChatter && <ChatterLookup map={map} result={chatter} onResult={result => {
          setChatter(result);
          const nodes = result == null ? [] : result.channels.flatMap(channel => byId.get(channel.channelId) ?? []);
          if (nodes.length > 0) { navigate(null, fitCommunityView(nodes)); setPanel("lookup"); }
        }} onSelect={node => select(node, "search")} />}
        {chatter != null && !lookupOpen && <div className="community-highlight-status"><span>{chatter.displayName ?? chatter.login}: {chatter.channels.length} highlighted</span><button className="community-text-button" onClick={() => setChatter(null)}>Clear</button></div>}
        {!searchOpen && group !== "all" && <div className="community-highlight-status">
          <span>{labels.get(group) ?? "No connections"}</span>
          <button className="community-text-button" onClick={() => { setGroup("all"); setPage(0); }}>All communities</button>
        </div>}
        {searchOpen && <div ref={results} id="community-search-results" className="community-search-results">
          <label htmlFor="community-filter">Community</label>
          <select id="community-filter" className="community-input" value={group} onChange={(event) => {
            const next = event.target.value; setGroup(next); setPage(0);
            const nodes = map.graph.nodes.filter((node) => (node.community ?? "ungrouped") === next);
            if (nodes.length > 0) {
              const xs = nodes.map((node) => node.x), ys = nodes.map((node) => node.y);
              const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
              const size = Math.max(300, Math.max(right - left, bottom - top) * 1.4);
              navigate(null, { x: (left + right - size) / 2, y: (top + bottom - size) / 2, size });
              setPanel("search");
            }
          }}><option value="all">All communities</option>
            {communities.map((item) => <option key={item.id} value={item.id}>{labels.get(item.id)} ({item.nodes.length}){categorySummaries.get(item.id) == null ? "" : ` · ${categorySummaries.get(item.id)!.title}`}</option>)}
            <option value="ungrouped">No connections ({unconnectedCount})</option>
          </select>
          <div className="community-list-heading"><span aria-live="polite">{formatCount(matches.length)} {matches.length === 1 ? "channel" : "channels"}</span><span>People</span></div>
          {matches.length === 0 ? <p className="community-no-results">No matching channels. Try another name or community. Some channels may not have enough recorded chat activity yet.</p> :
            <ul className="community-channel-list">{matches.slice(page * 8, page * 8 + 8).map((node) => <li key={node.id}><button onClick={() => select(node, "search")} aria-pressed={selected === node.id}>
              <span className="community-color" style={{ background: color(node.community) }} /><span>{name(node)}</span><small>{formatCount(participants(node))}</small>
            </button></li>)}</ul>}
          {matches.length > 8 && <div className="community-pagination"><button disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button><span>{page + 1} / {Math.ceil(matches.length / 8)}</span>
            <button disabled={(page + 1) * 8 >= matches.length} onClick={() => setPage(page + 1)}>Next</button></div>}
        </div>}
      </section>}

    {requested.length > 0 && selectedNode == null && <div className="community-details community-glass" role="status"><p>The linked channel is unavailable in this map. Find another channel or use Fit map to reset.</p></div>}
    {selectedNode != null && <ChannelDetails key={selectedNode.id} node={selectedNode} connections={connections} sort={connectionSort} onSort={setConnectionSort}
      period={`${formatDay(map.windowStart.slice(0, 10))} to ${formatDay(reportingEnd)}`}
      communitySize={communities.find(item => item.id === selectedNode.community)?.nodes.length ?? 0}
      categories={selectedNode.community == null ? null : categorySummaries.get(selectedNode.community) ?? null}
      onSelect={node => select(node, "connection")} onClose={() => navigate(null, view)} />}


    <div className="community-bottom-bar"><button className="community-help-button community-glass" aria-expanded={helpOpen} aria-controls="community-explanation" onClick={() => { setPanel(helpOpen ? null : "help"); }}>How it works <span aria-hidden="true">?</span></button>
      <span className="community-hint">Scroll to zoom · Drag to explore · Select a channel</span></div>
    <div className="community-map-controls community-glass" aria-label="Map controls">
      <button aria-label="Zoom in" title="Zoom in (+)" onClick={() => zoom(0.8)}>+</button><button aria-label="Zoom out" title="Zoom out (−)" onClick={() => zoom(1.25)}>−</button>
      <span className="community-zoom-level">{Math.round(homeView.size / view.size * 100)}%</span>
      <button className="community-fit" onClick={reset} title="Reset zoom and filters (Home)">Fit map</button>
    </div>
    {helpOpen && <section id="community-explanation" className="community-explanation community-glass" aria-labelledby="community-help-title">
      <div className="community-panel-heading"><h2 id="community-help-title">Reading the map</h2><button className="community-icon-button" aria-label="Close explanation" onClick={dismiss}>×</button></div>
      <p><strong>Each dot is a channel.</strong> Larger dots have more people observed in chat. Lines connect channels with shared people, and colors show detected communities.</p>
      <p>These are recorded chat communities, not all viewers or followers. Position is not geographic, and connections do not establish friendship or affiliation.</p>
      <p>People qualify after 3 messages in a channel{map.coverage.presence != null ? ", or presence on at least two dates at least six hours apart" : ""}. Channels need {thresholds.channelPeople} qualifying people; connections need {thresholds.sharedPeople} shared people. Each channel keeps its 10 strongest connections; a connection is shown when either endpoint keeps it.</p>
      <p>Channel names appear wherever they fit without overlapping. Zooming opens more space; off-screen channels do not limit the number of names. Selecting a channel prioritizes its connections without hiding other names.</p>
      <p>Optional category areas mark the central half of the largest locally connected core in each community, with at least four channels. Core channels must each connect to at least three others in the core; sparse channels and distant branches do not enlarge the circles. Communities without a core have no circle. These are visual guides, not exact membership boundaries. Area labels summarize recorded streaming categories for the channels used to draw each circle. A channel mainly streams a category when it accounts for at least 60% of its known category time. “Mostly” requires 60% of channels with category information to share that main category. Mixed categories can reflect variety streamers or different interests within a community; categories do not prove why people move between channels.</p>
      <p>The gray outer ring contains channels with no retained connections. They meet the {thresholds.channelPeople}-person threshold, but no other qualifying channel shares at least {thresholds.sharedPeople} qualifying people with them. Their position is only a way to keep them visible. Map options can hide them. Sparse channels have one or two retained connections and are hidden initially when denser groups exist; they still have a community. Search and chatter highlights can reveal hidden channels.</p>
      {map.coverage.presence != null && <>
        <p>Repeated presence includes people who do not write messages. It contributes one-quarter of the connection weight of messages. People seen through both sources count once.</p>
        <p>Chat presence does not prove someone watched the video. JOIN/PART coverage is incomplete, especially in rooms above 1,000 users. Missing observations do not mean someone was absent. Accounts observed across more than 50 channels contribute through messages only.</p>
        <p>Presence was recorded in {formatCount(map.coverage.presence.observedChannels)} channels; {formatCount(map.coverage.presence.presenceOnlyMemberships)} qualifying person–channel connections came from presence alone. Individual identities are never included in this map.</p>
        {map.coverage.presence.unresolvedEvents > 0 && <p>Some older presence observations could not be linked reliably to an account and were excluded.</p>}
      </>}
      <dl><dt>Reporting window</dt><dd>{formatDay(map.windowStart.slice(0, 10))} to {formatDay(reportingEnd)}</dd><dt>Last built</dt><dd>{formatDateTime(map.generatedAt)}, updated every night</dd>
        <dt>Qualifying observations</dt><dd>{formatDateTime(map.coverage.firstObservedAt)} to {formatDateTime(map.coverage.lastObservedAt)}</dd></dl>
      {map.coverage.unknownSource > 0 && <p>Some historical messages could not be verified as original channel messages and were excluded.</p>}
      <p>Scroll or pinch to zoom. Drag to pan. With the map focused, use arrow keys to pan, + / − to zoom, Home to reset, or / to search. Escape closes panels.</p>
    </section>}
    <p id="community-gesture-help" className="sr-only">Scroll or pinch to zoom. Drag or use arrow keys to pan. Plus and minus zoom; Home resets the map. Use Search channels to select a channel with the keyboard. Escape closes panels.</p>
  </div>;
}
