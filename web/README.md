# Sport Analyst

**Football research, not tips.**

Sport Analyst is a football-first betting research workspace for Nigerian punters.
It reads live prices from SportyBet, de-vigs them into fair probabilities in the
worker, and sets each fixture against current form, head-to-head history and
corners per game. A language model narrates the numbers; it never produces them.

The product rule is simple: **every number shown is computed from a feed, and
every gap is named out loud.** When the data cannot support a claim, the app says
so instead of filling the space with confident-sounding text.

---

## What it does

| Feature | How it works |
| --- | --- |
| Multi-league feed | 15 tracked competitions merged into one board, grouped by day |
| Day switching | Today, tomorrow or any date, filtered in the browser |
| Favourite leagues | Star a league and it pins to the front of the filters |
| Club badges | Team logos from ESPN's team feed, matched to SportyBet names |
| De-vigged probability | `p = (1/price) / Σ(1/price)`, averaged across books |
| Single-book honesty | Fixtures with one price are labelled *no line-shop* and show no edge |
| Research report | Price, form, head-to-head, corners per game, plus explicit gaps |
| Methodology and evidence | Explains market-derived probabilities, backtest rules and the absence of validated performance results |
| Booking code reader | Opens SportyBet codes into legs: fixture, market, pick, price |
| Convert code | Re-issues a SportyBet slip as a loadable SportyBet code; other source/destination books are explicitly unsupported |
| Combine codes | Merges up to 8 SportyBet codes, reports duplicate and already-started legs, and creates a new code |
| Leg research | Each pick checked against price, form, H2H and corners, with reasons |
| Avoid list | Legs the data argues against, named rather than buried |
| Trim to a target | *At least* keeps the safest legs until a combined price is reached; *at most* keeps the safest legs that fit under it ("trim this slip below 20 odds" in Ask). Legs that have kicked off are left out and listed. Swaps swaps a pick for a safer market when the book leans against it, lists swaps and cuts, and creates a new SportyBet code when all kept picks are bookable |
| Split by kickoff | Groups a slip by the hour each match starts |
| Ask and build | Ask handles research, date-range slip builds (for example, "build a game from Friday to Sunday with about 200 odds"), and follow-up questions about the selected slip. Builds scan upcoming SportyBet football fixtures across leagues, skip started matches, use at most 20 legs, and state actual combined odds, whether the target was reached, and whether a loadable code was created. |
| Fixture research | The Fixtures board's match action opens that event in Ask. The Worker supplies available price, form, head-to-head, corner and market context to the configured model; missing context is not invented. |
| Slip lab | Audit, convert at equivalent odds, EV and Kelly stake sizing |
| Tipsters | Records for Telegram channels (read from their public preview), X posts (added by link, dated from the post id) and users posting their own codes under a handle. A code counts only if posted before its first kickoff; it settles from SportyBet's results at one unit a slip. Ask answers "how has X done this month" from these records |
| My record | Local bet log with settled ROI and win rate. Bets logged with their SportyBet code settle themselves from the book's own results (void legs re-price a winner) |

---

## Where the data comes from

- **Prices:** SportyBet Nigeria's keyless facts-centre feed (`sportybet.com/api/ng`).
- **Booking codes:** SportyBet's own slip endpoint (`/orders/share/<code>`).
- **SportyBet code generation:** SportyBet's share endpoint (`POST /orders/share`); creates a loadable slip code only, never places a bet.
- **Form, head-to-head, corners:** ESPN team feeds and match summaries.
- **Narration:** an OpenAI-compatible gateway, configured with `AI_BASE_URL`, `AI_MODEL` and `OPENAI_API_KEY`.

The model receives a DATA block and is instructed to quote it exactly. It has no
permission to invent a referee, an injury, a line-up or a price.

---

## Honest limits

- **One priced book.** SportyBet is the only Nigerian book with an open price
  feed, so most fixtures are single-book. No cross-book edge is claimed.
- **SportyBet is the only supported code reader and minter.** Code conversion
  currently means re-issuing a SportyBet slip to SportyBet. Bet9ja, BetKing,
  GokaBet and 1xBet codes cannot be read or minted here.
- **Native code limits:** Generated codes require every selected fixture,
  market and outcome to map to a currently available SportyBet selection. The
  builder compares a defined set of football markets and uses de-vigged
  bookmaker prices as probabilities; these are not independent AI forecasts.
  It rejects an unavailable leg rather than silently dropping it. SportyBet's
  share API is an undocumented public endpoint, not a partner integration.
- **Screenshot import:** Slip images are not OCR-parsed yet. Add the selections
  manually or build from the live feed; images are not sent to an external
  service for recognition.
- **Referee and squad news are not published pre-match** by these feeds. They are
  listed as gaps, and bookings markets are not leaned on without a referee.
- **Research depth.** Deep research covers up to 40 legs per slip; longer slips
  say how many legs were left unchecked.
- **Special markets.** Slip analysis retains the bookmaker's settlement guide
  and shows it per leg. Early-goal, half-based, 1UP, excluded-goal and shots
  markets are not priced from ordinary full-time scores; combined conditions
  are modelled only when their semantics and settlement are readable.
- **Research coverage:** the 15 tracked competitions power the feed; slip
  research additionally searches Portuguese, Turkish, Scottish, Austrian,
  Swiss, Danish, Swedish and Polish league feeds. Fixtures outside ESPN's
  available competitions still get a book-price check only.

---

## Run it locally

```bash
npm install
cp .env.example .env      # add AI keys if you want narration
npm run dev               # http://127.0.0.1:8787
```

No key is required to browse prices or build a deterministic market-based slip.
Without `OPENAI_API_KEY`, Ask still builds slips from bookmaker data and reports
actual prices, but conversational analysis and narrated fixture research are
unavailable; the page displays this configuration status.

Run `npm test` for focused checks and `npm run check` for JavaScript syntax validation.
Run `npm run lint` and `npm run format:check` before opening a change; these are
also enforced by the Worker GitHub Actions workflow. On mobile, use the fixed
bottom navigation to move between Ask, Convert, Fixtures, and Record.

## Deploy the web app to Vercel

Create a Vercel project for this repository and set its **Root Directory** to
`web/`. The Vercel configuration publishes only `public/` as static assets and
runs `vercel-proxy.js` on `/api/*`, `/convert/*`, and `/go/*`, forwarding those
requests to the existing Worker router. Cloudflare deployment remains
available through Wrangler.

Create an Upstash Redis database and set `UPSTASH_REDIS_REST_URL` and
`UPSTASH_REDIS_REST_TOKEN` in the Vercel project settings for every environment
you intend to use. Also configure `OPENAI_API_KEY` (optional narration),
`AI_BASE_URL`, `AI_MODEL`, and `ODDS_API_KEY` (optional extra odds) as needed.
Never put production credentials in `.env.example` or commit them. The adapter
uses atomic Redis counters with 60-second expiry and preserves the existing
limits: 120 API requests/minute, 10 research/action requests/minute, and 20
public conversions/minute per client IP and route.

Tipster records live in the same Upstash database. Set `CRON_SECRET` to a long
random string so Vercel's daily cron (`vercel.json`) can call
`/api/tipsters/refresh`, which rescans followed Telegram channels and settles
open picks; records are also refreshed whenever one is opened. Without Redis
the Tipsters section reports that it needs a database and the rest of the app
is unaffected.

API and public-conversion requests fail closed with HTTP 503 when Redis is
unconfigured or unavailable. `/api/health` remains available to report
whether rate limiters are configured. Static pages can still load while the
API is unavailable. Preview locally with `npm run dev:vercel` after installing
the Vercel CLI, or deploy through Vercel's Git integration. The separate
Python/Reflex application remains on a WebSocket-capable host.

The bet record stays in this browser. Use **Export backup** before changing devices;
**Import backup** merges by record ID and never overwrites an existing entry.
Settled ROI excludes open stakes, while total staked still includes them.

## Social feed foundation

`migrations/0001_manual_tipster_feed.sql` defines the initial D1 schema for
profiles, follows, manual slip posts and their legs, stars, comments and custom
feed filters. It is not wired into the Worker yet: a D1 binding and authenticated
user identity must be configured before social feed routes can safely read or
write this data.

Cloudflare rate limits are approximate per location and per client IP + API route:
120 requests/minute for API routes and an additional 10/minute for research,
Ask, slip reading, conversion, combining, trimming and building. Change the two `namespace_id` values in
`wrangler.toml` if they are already used by another rate-limit binding in your account.

Deploy with Wrangler (`npm run deploy`), the Freebuff Sites deployer, or Vercel
as described above. Static assets live in `public/`; Cloudflare routes and
adapters live in `worker.js`, with a Vercel routing adapter in
`vercel-proxy.js`.

GitHub Actions (`.github/workflows/web.yml`) runs `npm run check`, `npm run
lint`, `npm run format:check` and `npm test` on relevant pushes and pull
requests, and deploys `main` with `wrangler deploy` once the repository has
`CLOUDFLARE_API_TOKEN` (the "Edit Cloudflare Workers" token template) and
`CLOUDFLARE_ACCOUNT_ID` secrets. Without them the deploy is skipped. AI and odds
keys stay Cloudflare secrets (`wrangler secret put`), not GitHub ones.

---

## Repository layout

```
worker.js              Worker routes, feed adapters, calculations, prompts
public/index.html      the app shell
public/style.css       red/black theme, motion, layout
public/app.js          client logic: feed, days, research, slip, build
public/img/logo.svg    the shield mark
migrations/            D1 schema for the planned manual tipster feed
scripts/               AI key checks and setup helpers
web/                   the Worker build published from this repo
```

The separate Reflex/Python research app remains under the repository root's
`app/` package, with service modules in `app/services/`, Python unit tests in
`tests/python/`, and database migrations in `db_migrations/`.

---

## Roadmap

- Official bookmaker integrations and code support for other books.
- Wider research coverage beyond the supplemental ESPN leagues.
- Referee and confirmed line-up feeds for bookings research.
- Multi-book pricing so real cross-book edges can be measured.

---

18+. Research is not betting advice and never guarantees an outcome. Stake only
what you can afford to lose.
