import { publicPage, website } from "./visit-data";
import { preference } from "./visit-preference";

export function enabled() {
  return process.env.NODE_ENV === "production" && location.origin === "https://" + website && preference() === "on";
}

function send(path: string, metric?: string, value?: number) {
  if (!enabled()) return;
  void fetch("/visit", {
    method: "POST", headers: { "Content-Type": "application/json" },
    credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", keepalive: true,
    body: JSON.stringify({ path, metric, value })
  }).catch(() => { /* Optional measurements are never retried. */ });
}

export function observePage(pathname: string) {
  const path = publicPage(pathname);
  if (!path) return;
  let viewed = false;
  const reported = new Set<string>();
  const visible = () => {
    if (viewed || document.visibilityState !== "visible" || location.pathname !== pathname || !enabled()) return;
    viewed = true;
    send(path);
  };
  visible();
  document.addEventListener("visibilitychange", visible);
  return {
    report(name: string, value: number) {
      if (!viewed || location.pathname !== pathname || reported.has(name)) return;
      reported.add(name);
      send(path, name, value);
    },
    stop() {
      viewed = false;
      document.removeEventListener("visibilitychange", visible);
    }
  };
}
