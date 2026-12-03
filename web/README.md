# Sport Analyst

**Football research, not tips.**

Sport Analyst is a football-first betting research workspace for Nigerian punters.
It reads live prices from SportyBet, de-vigs them into fair probabilities in the
server, and sets each fixture against current form, head-to-head history and
corners per game. Claude (Anthropic's API) narrates the numbers; it never produces them.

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
| Booking code reader | Opens SportyBet codes into legs: fixture, market, pick, price |
| Convert code | Re-issues a SportyBet slip as a loadable SportyBet code; other source/destination books are explicitly unsupported |
| Combine codes | Merges up to 8 SportyBet codes, reports duplicate and already-started legs, and creates a new code |
| Leg research | Each pick checked against price, form, H2H and corners, with reasons |
| Avoid list | Legs the data argues against, named rather than buried |
| Trim to a target | Keeps the safest legs until a combined price is reached, swaps a pick for a safer market when the book leans against it, lists swaps and cuts, and creates a new SportyBet code when all kept picks are bookable |
| Split by kickoff | Splits a SportyBet slip into one new code per kickoff window (same kickoff, 1h, 2h, 3h or 12h); started legs are left out and listed. Also works from Ask: "4K9TZQ split by kickoff time" or "split this into 2 hour groups" |
| Build a slip | "Give me 10 odds" → compares SportyBet match result, double chance, half-point handicaps, half-step goal totals, both-teams-to-score and win-to-nil markets; creates a native code when every chosen market is bookable |
| Ask desk | One chat for every job: paste a code and say *convert*, *trim to 20 odds*, *combine*, or *which leg is risky?*; ask for *10 odds for tonight*; or ask a research question. Follow-ups like "safest 20 odds from this" reuse the last code in the thread, which is kept in this browser across reloads |
| Slip lab | Audit, convert at equivalent odds, EV and Kelly stake sizing |
| My record | Local bet log with settled ROI and win rate |

---

## Where the data comes from

- **Prices:** SportyBet Nigeria's keyless facts-centre feed (`sportybet.com/api/ng`).
- **Booking codes:** SportyBet's own slip endpoint (`/orders/share/<code>`).
- **SportyBet code generation:** SportyBet's share endpoint (`POST /orders/share`); creates a loadable slip code only, never places a bet.
- **Form, head-to-head, corners:** ESPN team feeds and match summaries.
- **Narration:** Anthropic's Claude API (`claude-opus-5-5` by default), via the official `@anthropic-ai/sdk`. Set `ANTHROPIC_API_KEY`; `ANTHROPIC_MODEL` overrides the model.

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
cp .env.example .env      # add ANTHROPIC_API_KEY if you want narration
npm run dev               # http://127.0.0.1:8787
npm run check-ai          # confirms the key and model work
```

No key is required to browse prices. Without `ANTHROPIC_API_KEY` the market tables
still work and the AI panels report that narration is disabled.

Run `npm test` for focused checks and `npm run check` for JavaScript syntax validation.
On mobile, use the fixed bottom navigation to move between the feed, research,
code reader, Ask, slip lab and record.

The bet record stays in this browser. Use **Export backup** before changing devices;
**Import backup** merges by record ID and never overwrites an existing entry.
Settled ROI excludes open stakes, while total staked still includes them.

## Social feed foundation

`migrations/0001_manual_tipster_feed.sql` defines the initial D1 schema for
profiles, follows, manual slip posts and their legs, stars, comments and custom
feed filters. It is not wired into the app yet: a SQL database (for example
Vercel Postgres/Neon, after porting the schema) and authenticated user identity must be
configured before social feed routes can safely read or write this data.

## Deploy on Vercel

Import the repository in Vercel and set **Root Directory** to `web`. No build
step is needed: `public/` is served as static files and `api/index.js` is a
Vercel Function that hands every `/api/*`, `/convert/*` and `/go/*` request to
the handler in `worker.js` (see `vercel.json`). Add `ANTHROPIC_API_KEY` (and
optionally `ANTHROPIC_MODEL`, `ODDS_API_KEY`) under Project Settings →
Environment Variables. Functions may run up to 60 seconds, which slip research needs.

Rate limits: 120 requests/minute per client IP and API route, plus 10/minute for
research, Ask, slip reading, conversion, combining, trimming, building and
splitting. On Vercel these counters live in each function instance, so they are
approximate; for strict limits pass a shared limiter (anything with
`limit({ key }) → { success }`, such as an Upstash Redis adapter) as
`API_RATE_LIMITER` / `AI_RATE_LIMITER` in the env given to the handler.

---

## Repository layout

```
worker.js              all routes, feed adapters, maths, prompts
api/index.js           Vercel Function entry that calls worker.js
vercel.json            rewrites and function settings
public/index.html      the app shell
public/style.css       red/black theme, motion, layout
public/app.js          client logic: feed, days, research, slip, build
public/img/logo.svg    the shield mark
migrations/            D1 schema for the planned manual tipster feed
scripts/               dev server, Claude key check and setup helpers
```

The original Reflex/Python research app remains in `app/`, `db_migrations/` and
`scripts/` at the repository root.

---

## Roadmap

- Official bookmaker integrations and code support for other books.
- Wider research coverage beyond the supplemental ESPN leagues.
- Referee and confirmed line-up feeds for bookings research.
- Multi-book pricing so real cross-book edges can be measured.

---

18+. Research is not betting advice and never guarantees an outcome. Stake only
what you can afford to lose.
