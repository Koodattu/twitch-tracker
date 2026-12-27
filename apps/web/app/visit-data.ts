export const website = "twitchtracker.koodattu.dev";

const pages = [
  [/^\/$/, "/"],
  [/^\/channels$/, "/channels"],
  [/^\/communities$/, "/communities"],
  [/^\/channels\/[a-zA-Z0-9_]{1,25}$/, "/channels/:login"],
  [/^\/channels\/[a-zA-Z0-9_]{1,25}\/streams$/, "/channels/:login/streams"],
  [/^\/channels\/[a-zA-Z0-9_]{1,25}\/data$/, "/channels/:login/data"],
  [/^\/streams\/[0-9]{1,20}$/, "/streams/:id"],
  [/^\/streams\/[0-9]{1,20}\/events$/, "/streams/:id/events"]
] as const;

export function publicPage(pathname: string) {
  return pages.find(([pattern]) => pattern.test(pathname))?.[1];
}

export function visitEvent(input: unknown) {
  if (!input || typeof input !== "object" || !("path" in input)) return null;
  const pathname = pages.find(([, path]) => path === input.path)?.[1];
  if (!pathname) return null;
  const size = Object.keys(input).length;
  if (size === 1) return { type: "pageview", pathname };
  if (size !== 3 || !("metric" in input) || !("value" in input)) return null;

  const { metric, value } = input;
  if (typeof metric !== "string" || !["LCP", "INP", "FCP", "TTFB", "CLS"].includes(metric)) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > (metric === "CLS" ? 100 : 120000)) return null;
  const rounded = metric === "CLS" ? Math.round(value * 10000) / 10000 : Math.round(value);
  return { type: "performance", pathname, [metric.toLowerCase()]: rounded };
}
