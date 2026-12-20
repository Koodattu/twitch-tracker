import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";

export function getDetailPageNumber(value: string | undefined) {
  const page = Number(value ?? 1);
  return Number.isInteger(page) && page >= 1 && page <= 100_000 ? page : 1;
}

export const getApiBaseUrl = () => {
  return process.env.INTERNAL_API_URL ?? process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
};

export async function getPublicApiInit(): Promise<RequestInit> {
  const cookieHeader = (await cookies()).toString();
  return cookieHeader === ""
    ? {}
    : { cache: "no-store", headers: { Cookie: cookieHeader } };
}

export async function getAuthenticatedApiInit(): Promise<RequestInit> {
  const cookieHeader = (await cookies()).toString();
  return cookieHeader === ""
    ? { cache: "no-store" }
    : { cache: "no-store", headers: { Cookie: cookieHeader } };
}

export async function getApiData<T>(path: string, init?: RequestInit): Promise<T | null> {
  try {
    const fetchInit =
      init?.cache === "no-store"
        ? init
        : {
            next: { revalidate: 15 },
            ...init
          };
    const timeoutSignal = AbortSignal.timeout(10_000);
    const response = await fetch(`${getApiBaseUrl()}${path}`, {
      ...fetchInit,
      signal: fetchInit.signal == null ? timeoutSignal : AbortSignal.any([fetchInit.signal, timeoutSignal])
    });

    if (!response.ok) {
      return null;
    }

    const payload = (await response.json()) as { data?: T };
    return payload.data ?? null;
  } catch {
    return null;
  }
}

type Me = {
  user: null | {
    appUserId: string;
    twitchUserId: string;
    login: string;
    displayName: string | null;
    profileImageUrl: string | null;
    isAdmin: boolean;
  };
  mode: string;
  authConfigured: boolean;
};

// Only share the account lookup within this React server request.
export const getViewer = cache(async () => getApiData<Me>("/api/me", await getAuthenticatedApiInit()));
