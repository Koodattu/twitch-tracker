const artBase = "https://static-cdn.jtvnw.net/ttv-boxart";
const retryMs = 60 * 60_000;
const sizes = { small: "144x192", large: "285x380" };
export type CategoryArtSize = keyof typeof sizes;

/**
 * Twitch stores box art under two names: newer games only have the `_IGDB`
 * file, and some categories only have the plain one. A missing file redirects
 * to a generic picture instead of failing, so check before sending anyone there.
 */
export function createCategoryArt(request: typeof fetch = fetch) {
  const known = new Map<string, { name: string | null; checkedAt: number }>();
  const url = (name: string, size: CategoryArtSize) => `${artBase}/${name}-${sizes[size]}.jpg`;

  return async (id: string, size: CategoryArtSize = "small") => {
    const cached = known.get(id);
    if (cached?.name != null) return url(cached.name, size);
    if (cached != null && Date.now() - cached.checkedAt < retryMs) return null;
    for (const name of [`${id}_IGDB`, id]) {
      try {
        const response = await request(url(name, size), { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(3_000) });
        if (response.status === 200) {
          known.set(id, { name, checkedAt: Date.now() });
          return url(name, size);
        }
      } catch {
        // Twitch could not be reached, which says nothing about the picture.
        return null;
      }
    }
    known.set(id, { name: null, checkedAt: Date.now() });
    return null;
  };
}
