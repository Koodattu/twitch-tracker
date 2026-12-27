"use client";

import { usePathname } from "next/navigation";
import { useReportWebVitals } from "next/web-vitals";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { enabled, observePage } from "./visit-browser";
import { publicPage } from "./visit-data";
import { subscribe } from "./visit-preference";

export function WebsiteVisits() {
  const active = useSyncExternalStore(subscribe, enabled, () => false);
  return active ? <VisiblePages /> : null;
}

type Report = Parameters<typeof useReportWebVitals>[0];

function VisiblePages() {
  const pathname = usePathname();
  const [landing] = useState(pathname);
  const firstPage = useRef<ReturnType<typeof observePage>>(undefined);
  const navigated = useRef(false);

  useEffect(() => {
    const page = observePage(pathname);
    // Document metrics can include later interactions. Stop at the first navigation.
    if (!navigated.current) firstPage.current = page;
    return () => {
      page?.stop();
      firstPage.current = undefined;
      navigated.current = true;
    };
  }, [pathname]);

  const report = useCallback<Report>(({ name, value }) => firstPage.current?.report(name, value), []);
  return publicPage(landing) ? <DocumentVitals report={report} /> : null;
}

function DocumentVitals({ report }: { report: Report }) {
  useReportWebVitals(report);
  return null;
}
