"use client";

import { useState, useSyncExternalStore } from "react";
import { preference, setPreference, subscribe } from "../visit-preference";

export function AnalyticsChoice() {
  const state = useSyncExternalStore(subscribe, preference, () => null);
  const [failed, setFailed] = useState(false);
  if (state === "browser") return <p>Your browser has asked us to keep website analytics off.</p>;
  if (state === "unavailable") return <p>Website analytics are off because this browser blocks local storage.</p>;

  function toggle() {
    try {
      setPreference(state === "off");
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }

  return <>
    <p role="status">{state === null ? "Checking your browser settings…" :
      state === "on" ? "Website analytics are on in this browser." : "Website analytics are off in this browser."}</p>
    <button className="button button-secondary" disabled={state === null} onClick={toggle}>
      {state === "off" ? "Turn on website analytics" : "Turn off website analytics"}
    </button>
    {failed ? <p role="alert">We couldn’t save your choice. Check your browser’s storage settings and try again.</p> : null}
  </>;
}
