import "server-only";
import type { CategoryInsights, LiveStreamSummary, SceneInsights } from "@twitch-tracker/shared";
import { getApiData, getPublicApiInit } from "./api-client";

// Every request checks who may be shown, so none of these are cached here.
const read = async <T>(path: string) => getApiData<T>(path, { ...await getPublicApiInit(), cache: "no-store" });

export const getSceneInsights = () => read<SceneInsights>("/api/insights");
export const getCategoryInsights = (id: string) => read<CategoryInsights>(`/api/categories/${encodeURIComponent(id)}`);
export const getLiveStreams = () => read<LiveStreamSummary[]>("/api/streams/live");
