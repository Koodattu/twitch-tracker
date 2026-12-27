const key = "twitch-tracker:analytics-off";

export function preference() {
  if (navigator.doNotTrack === "1" || ("globalPrivacyControl" in navigator && navigator.globalPrivacyControl === true)) return "browser";
  try {
    return localStorage.getItem(key) === null ? "on" : "off";
  } catch {
    return "unavailable";
  }
}

export function subscribe(refresh: () => void) {
  window.addEventListener("storage", refresh);
  window.addEventListener("pageshow", refresh);
  return () => {
    window.removeEventListener("storage", refresh);
    window.removeEventListener("pageshow", refresh);
  };
}

export function setPreference(enabled: boolean) {
  if (enabled) localStorage.removeItem(key);
  else localStorage.setItem(key, "1");
  window.dispatchEvent(new Event("storage"));
}
