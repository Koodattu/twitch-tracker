import type { Metadata, Viewport } from "next";
import { Suspense } from "react";
import "./globals.css";
import { getViewer } from "./api-client";
import { AppHeader } from "./navigation";
import { WebsiteVisits } from "./website-visits";

export const metadata: Metadata = {
  title: {
    default: "Twitch Tracker",
    template: "%s · Twitch Tracker"
  },
  description: "Live Finnish Twitch stream, channel, and chat activity analytics."
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#0b0d13"
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main-content">Skip to content</a>
        <Suspense fallback={<AppHeader viewer={null} authConfigured={false} loading />}>
          <ViewerHeader />
        </Suspense>
        <main className="shell" id="main-content">{children}</main>
        <footer className="site-footer"><a href="/privacy">Website privacy</a></footer>
      </body>
    </html>
  );
}

async function ViewerHeader() {
  const me = await getViewer();

  return <>
    <AppHeader viewer={me?.user ?? null} authConfigured={me?.authConfigured ?? false} />
    {process.env.WEBSITE_ANALYTICS === "on" ? <WebsiteVisits /> : null}
  </>;
}
