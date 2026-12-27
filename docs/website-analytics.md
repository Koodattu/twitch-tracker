# Website analytics

Twitch Tracker maintainers use the private [Rybbit overview](https://analytics.koodattu.dev/5/main)
to decide which public sections to improve and [Performance](https://analytics.koodattu.dev/5/performance)
to check loading and responsiveness. Compare daily visitor estimates, sessions with views and views
by page category over complete weeks in Europe/Helsinki. Daily identifiers rotate at UTC midnight.
Shared networks, opt-outs, blockers and bot filtering affect counts. A view means a page opened,
even if its data was unavailable. It says nothing about who watched a stream.

## Scope

One visible pageview per pathname change, including the first load. Query changes, refocusing and
polling add none. Only the following categories leave the browser.

| Section | Category |
| --- | --- |
| Live streams, channel list, community map | `/`, `/channels`, `/communities` |
| Channel overview, streams, public data | `/channels/:login`, `/channels/:login/streams`, `/channels/:login/data` |
| Stream overview and events | `/streams/:id`, `/streams/:id/events` |

Login names and IDs are literal placeholders. Stream data includes private tabs and is excluded,
as are chat, chatter summaries, account, internal, privacy and unknown routes. No query, fragment,
referrer, title, screen contents, account identity or conversion events. Next.js supplies up to one
performance sample per name on the initial visible page before navigation. TTFB, FCP, LCP and INP
are milliseconds. CLS is unitless. Missing samples are unknown.

## Operation

Collection defaults on for https://twitchtracker.koodattu.dev with a [footer opt-out](/apps/web/app/privacy/page.tsx).
Only a refusal is saved in local storage. DNT, GPC or unavailable storage disables measurement.
This preference is independent of broadcaster privacy requests. Review the notice and permission
model before expanding collection. Rybbit uses a daily salted ID, estimates location and device,
and has IP storage, replay and automatic capture disabled. Ordinary events expire after 24 months,
backups rotate after 30 days and qualifying monthly totals persist until site deletion.

The private Next.js server accepts same-origin JSON at `POST /visit`. Public Caddy must replace
X-Forwarded-For with one address. Only that address and the browser user agent accompany rebuilt
events to Koodattu Rybbit. Set `WEBSITE_ANALYTICS=off` and recreate web to stop forwarding,
including old clients. No SDK or key is needed.

Run `pnpm exec vitest run apps/web/app/visit.test.ts` with mocked delivery. After deployment,
check one visible homepage and Channels navigation for two pageviews, then turn analytics off
and reload. Expect no further collection. Restore the original preference. Check stored categories
and performance in site 5 before using trends. Never send test identifiers or automate traffic there.
