import type { Metadata } from "next";
import { AnalyticsChoice } from "./choice";

export const metadata: Metadata = { title: "Website privacy" };

export default function PrivacyPage() {
  return (
    <article className="website-privacy">
      <h1>Website privacy</h1>
      <p>We use our own Rybbit server to estimate daily visitors, see which public sections people use and
        check how quickly pages load and respond.</p>
      <section className="panel">
        <AnalyticsChoice />
        <p>Turning analytics off saves a preference in this browser until you clear site data or turn it back on.
          We also respect Do Not Track and Global Privacy Control.</p>
      </section>
      <h2>What we measure</h2>
      <p>We record page categories and performance timings. We leave out channel names, stream IDs,
        searches, chat, private data and account pages. We don’t link visits to your Twitch account.</p>
      <p>Rybbit uses your IP address and browser information to estimate your location, identify your
        device type and count visits with an identifier that changes daily. It can record an approximate
        city and browser details. It doesn’t store your IP address with visits.</p>
      <h2>How long we keep it</h2>
      <p>Visit records expire after 24 months. Backups can retain copies for another 30 days.
        We keep monthly totals indefinitely.</p>
      <p>For privacy questions or requests, email <a className="text-link" href="mailto:juha@ala-ranta.la">juha@ala-ranta.la</a>.
        To manage your Twitch data, go to <a className="text-link" href="/me#privacy">account privacy controls</a>.</p>
    </article>
  );
}
