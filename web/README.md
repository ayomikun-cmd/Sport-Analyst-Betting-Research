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

| Feature                  | How it works                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multi-league feed        | 15 tracked competitions merged into one board, grouped by day                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Day switching            | Today, tomorrow or any date, filtered in the browser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Favourite leagues        | Star a league and it pins to the front of the filters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Club badges              | Team logos from ESPN's team feed, matched to SportyBet names                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| De-vigged probability    | `p = (1/price) / Σ(1/price)`, averaged across books                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Single-book honesty      | Fixtures with one price are labelled _no line-shop_ and show no edge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Research report          | Price, form, head-to-head, corners per game, plus explicit gaps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Booking code reader      | Opens SportyBet codes into legs: fixture, market, pick, price                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Convert code             | Re-issues a SportyBet slip as a loadable SportyBet code; other source/destination books are explicitly unsupported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Combine codes            | Merges up to 8 SportyBet codes, reports duplicate and already-started legs, and creates a new code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Leg research             | Each pick checked against price, form, H2H and corners, with reasons                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Avoid list               | Legs the data argues against, named rather than buried                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Trim to a target         | _At least_ keeps the safest legs until a combined price is reached; _at most_ keeps the safest legs that fit under it ("trim this slip below 20 odds" in Ask). Legs that have kicked off are left out and listed. Swaps swaps a pick for a safer market when the book leans against it, lists swaps and cuts, and creates a new SportyBet code when all kept picks are bookable                                                                                                                                                                                                                                                                   |
| Split by kickoff         | Splits a SportyBet slip into one new code per kickoff window (same kickoff, 1h, 2h, 3h or 12h; Lagos time). Legs that have kicked off are left out. Reader button, or ask "split this slip by kickoff time" / "split ABC123 into 2 hour groups"                                                                                                                                                                                                                                                                                                                                                                                                   |
| Ask and build            | Ask handles research, date-range builds and follow-ups about the selected slip. With no sport selected it checks major football, NBA, NFL, MLB and NHL competitions first; if qualifying picks cannot reach the requested odds, it may widen only to the curated secondary football leagues. All-sport builds require picks from at least two sports, use only priced markets that clear the quality checks, and never add weaker picks just to hit a target. Non-football picks use moneyline prices only. Mixed-sport slips do not create a SportyBet code. Chats (up to 12, 60 messages each) and slip context are saved in this browser only. |
| Fixture research         | The Fixtures board's match action opens that event in Ask. The Worker supplies available price, form, head-to-head, corner and market context to the configured model; missing context is not invented.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Track record page (`#track-record`, `GET /api/ledger`) | Every option the builder prices is logged before kickoff, picked or not (selection, price, de-vigged chance, the fixture's 1X2 / over 2.5 / GG chances, hours to kickoff). The daily cron settles them from SportyBet's results list on the 90-minute score, adds team form and head-to-head from ESPN matches played before kickoff, reads goal order from ESPN with API-Football as a second source, and saves closing prices shortly before kickoff (picks on our own slips are read every five minutes in the last hour by the QStash timer). The page shows slip win rate and ROI, leg hit rate, Brier score against the implied-price baseline, calibration, a separate streak-slip view, streak rule checks (with rules that do not help switched off), the fitted streak chance model once enough legs settle, closing-price results, what was learned from lost picks (each lost pick on a built or edited slip is checked for a warning sign, and a sign that costs picks is marked down in Build and Edit, see `web/lessons.js`), stuck streak legs with a manual goal-order box (`POST /api/ledger/stuck`), and recent settled legs; `/api/ledger/export.csv` downloads the dataset. Needs the Upstash database |
| Tipsters                 | Records for Telegram channels (read from their public preview), X posts (added by link, dated from the post id) and users posting their own codes under a handle. A code counts only if posted before its first kickoff; it settles from SportyBet's results at one unit a slip. Ask answers "how has X done this month" from these records                                                                                                                                                                                                                                                                                                       |
| Build chat | Ask for a slip in plain words: by odds, by games, or by stake and win ("turn ₦100 into ₦100,000 this week"). Convert requests open the Convert page with the code filled in |
| Same payout, fewer games | From a slip in the chat or in My slips: slips that pay the same with fewer games, with their real chances and SportyBet's win bonus. Optional weekly limit |
| My slips | Open codes side by side: matches they share, prices that moved, picks that closed and players newly out, with a new version one click away. Also says when SportyBet opens more NBA games |
| Draw finder | "Give me the best 5 likely teams to draw today" ranks every draw SportyBet sells, small leagues included, by its price and shows recent results beside each. The day's 20 likeliest are logged and scored |
| NBA slips | Compares SportyBet with a second bookmaker and lists who is out. Games not on sale yet are named |
| Telegram bot | Send a code, a screenshot or a question and get the answer in the chat: what is on a slip, cuts to any odds, riskiest picks, combined codes, a slip from another bookmaker, built slips, and alerts when followed tipsters post. Private chats only |
| Convert a screenshot | Reads the picks on up to four screenshots of a slip from any bookmaker and rebuilds it as a SportyBet code. A pick is carried only when it is a known bet at a similar price; the rest are listed with the reason. Pictures are not kept |
| Install as an app | The site installs from the browser on phones and computers, opens without a connection and puts alerts on a phone. Prices and codes are never saved for offline use |
| Five tabs | Feed (punters' slips), Discover (punters and fixtures), Convert (convert, edit odds, build), Alerts, and Me (my slips, live, track record, following). `public/views.js` shows one view at a time from the address |
| Punters' slips | New codes from nine punters' public Telegram pages, as tickets with odds, first kickoff and result. Slips over 1,000 or 10,000 odds are also cut to those totals. "See slip" shows the original first, then each edit with what was kept, swapped and taken out. A Bet9ja code gets a SportyBet copy, a picture is used only when its code opens the same slip, and a slip posted as several codes is joined first |
| Following and alerts | Follow punters to fill the Feed and Alerts, with a notice when they post and when a slip wins. Kept in the browser |
| Games to add by hand | SportyBet stopped selling "both teams to receive a card", so Ask lists the likeliest matches with a fair price instead of making a code. Bet9ja and GOKAbet sell it, and their terms forbid automated tools, so nothing here reads their prices or books there |
| Punter pages | Each punter has a page (`#punter=<handle>`): slips won, what ₦100 gave back, results by total odds and by kind of bet, and which games lost each slip |
| Pick-by-pick scores | Settled slips show how many picks were right and which games lost them, beside our edits of the same slip. Discover compares all their picks with all of ours |
| What ₦100 is worth | Shown on feed slips, edits, conversions and new codes: the average that comes back for each ₦100, from SportyBet's own prices without its cut |
| This month | Mark a slip in My slips as placed with its stake. Bets settle from the code, and Me shows what was staked and what came back this month. Kept in the browser |
| Move to a new phone | A private 16-character code keeps a copy of the browser's saved things, locked in the browser before it is sent (`public/sync-code.js`, `sync.js`). The site cannot read it, and a lost code cannot be recovered |
| Share to Convert | On Android, share a screenshot or code to the installed app and it converts |
| Posting key backup | Download a tipster handle's key as a file and restore it in another browser |

---

## Where the data comes from

- **Prices:** SportyBet Nigeria's keyless facts-centre feed (`sportybet.com/api/ng`).
- **Other sports and cross-book prices:** ESPN scoreboard prices when available;
  optionally The Odds API with `ODDS_API_KEY`. For an all-sport build, non-SportyBet
  prices need at least two bookmakers, and the builder refuses to silently fall
  back to football when a second sport has no qualifying prices.
- **Booking codes:** SportyBet's own slip endpoint (`/orders/share/<code>`).
- **SportyBet code generation:** SportyBet's share endpoint (`POST /orders/share`); creates a loadable slip code only, never places a bet.
- **Form, head-to-head, corners:** ESPN team feeds and match summaries.
- **Narration:** free OpenAI-compatible chat APIs tried strongest first: Gemini (`GEMINI_API_KEY`, default `gemini-flash-latest`), Groq (`GROQ_API_KEY`, default `openai/gpt-oss-120b`), Groq's lighter `GROQ_FALLBACK_MODEL`, then OpenRouter (`OPENROUTER_API_KEY`, default `openrouter/free`). Only providers with a key join the chain; when one hits its free-tier limit or fails, the next takes over. `AI_PROVIDERS` (e.g. `groq,gemini,openrouter`) changes the order. If every provider is busy the AI panels say so and the numbers still work.

The model receives a DATA block and is instructed to quote it exactly. It has no
permission to invent a referee, an injury, a line-up or a price.

---

## Honest limits

- **One priced book.** SportyBet is the only Nigerian book with an open price
  feed, so most fixtures are single-book. No cross-book edge is claimed.
- **Multi-sport coverage.** NBA, NFL, MLB and NHL builds need supported
  moneyline prices from at least two bookmakers. Coverage varies by event,
  region and provider plan; `ODDS_API_KEY` may be needed. The current feeds do
  not provide the same form, lineup, injury or settlement coverage for every
  sport, and market probabilities are not predictions or guarantees.
- **Saved Ask chats.** Conversation history is stored in browser local storage,
  not synchronized to an account or another device. Clearing site data removes
  it. A configured `GROQ_API_KEY` is still required for free-form AI
  follow-up discussion; deterministic slip building does not require that key.
- **Codes are made for SportyBet only.** Code conversion
  writes SportyBet codes only. Bet9ja codes can be read and carried over while
  their games are open; codes for Bet9ja, BetKing, GokaBet and 1xBet cannot be made.
- **Native code limits:** Generated codes require every selected fixture,
  market and outcome to map to a currently available SportyBet selection. The
  builder compares a defined set of football markets and uses de-vigged
  bookmaker prices as probabilities; these are not independent AI forecasts.
  It rejects an unavailable leg rather than silently dropping it. SportyBet's
  share API is an undocumented public endpoint, not a partner integration.
- **Screenshot import:** Slip images are not OCR-parsed yet. Add the selections
  manually or build from the live feed; images are not sent to an external
  service for recognition.
- **Team news covers the bigger leagues only.** Picks from other leagues say
  that no source covers them. Referees are not published pre-match, so bookings
  markets are not leaned on without one.
- **SportyBet limits requests** (code 19411, sent with status 200). The planner,
  draw finder and NBA pages share one saved list, refreshed every five minutes.
  When SportyBet says stop, requests pause for 30 seconds and a list up to 45
  minutes old is used. Past results for the draw finder are collected by the
  daily job, a few days a night, so that background fills in over about a week.
- **My slips checks only while the page is open**, and each time you come back.
  Nothing reaches a phone while the site is closed.
- **The weekly limit is a reminder.** It counts the bets marked as placed, stops new
  planner codes in this browser, and can be changed at any time.
- **A draw is still a one-in-three pick at best.** Five of them landing together
  is about 1 in 330, and the bookmaker's cut is counted on every one.
- **Results change the picks only with enough evidence:** at least 100 settled
  matches in a market and a gap too big to be luck. Until then nothing moves.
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
cp .env.example .env      # add GROQ_API_KEY if you want narration
npm run dev               # Node dev server on http://127.0.0.1:8787 (Node 22+)
npm run check-ai          # optional: confirm the Groq key and model work
```

No key is required to browse prices or build a deterministic market-based slip.
Without `GROQ_API_KEY`, Ask still builds slips from bookmaker data and
reports actual prices, but conversational analysis and narrated fixture
research are unavailable; the page displays this configuration status.

Run `npm test` for focused checks and `npm run check` for JavaScript syntax validation.
`npm run test:browser` clicks through the site in the installed Chrome at phone and
computer width, with recorded answers. `RECORD=http://localhost:8787 npm run test:browser`
records them again from a running local copy (set `CODE` in the test to a slip that is still open).
Run `npm run lint` and `npm run format:check` before opening a change; these are
also enforced by the Worker GitHub Actions workflow. On mobile, use the fixed
bottom navigation to move between Feed, Discover, Convert, Alerts and Me.

## Deploy the web app to Vercel

Create a Vercel project for this repository and set its **Root Directory** to
`web/`. The Vercel configuration publishes only `public/` as static assets and
runs `vercel-proxy.js` on `/api/*`, `/convert/*`, and `/go/*`, forwarding those
requests to the Worker-style router in `worker.js`. Vercel is the only
deployment target; there is no Cloudflare/Wrangler path.

Create an Upstash Redis database and set `UPSTASH_REDIS_REST_URL` and
`UPSTASH_REDIS_REST_TOKEN` in the Vercel project settings for every environment
you intend to use. Also configure `GROQ_API_KEY` (optional Groq
narration), `GROQ_MODEL` (optional override), and `ODDS_API_KEY`
(optional extra odds) as needed.
Never put production credentials in `.env.example` or commit them. The adapter
uses atomic Redis counters with 60-second expiry and preserves the existing
limits: 120 API requests/minute, 10 research/action requests/minute (research,
Ask, slip reading, conversion, combining, trimming, splitting and building), and
20 public conversions/minute per client IP and route.

Tipster records live in the same Upstash database. Set `CRON_SECRET` to a long
random string so Vercel's daily cron (`vercel.json`) can call
`/api/tipsters/refresh`, which rescans followed Telegram channels and settles
open picks; records are also refreshed whenever one is opened. Without Redis
the Tipsters section reports that it needs a database and the rest of the app
is unaffected.

### Building to a target

The builder first tries to reach the asked odds with safer legs (40%+ chance,
1.20–4.00). If they cannot get there it does not stop short: it rebuilds from
longer prices (down to a 12% chance, up to 12.00, still one leg per game, at
most 10 legs) and keeps the set most likely to land. Those legs are tagged
**risky**, and the slip shows its chance at the book's prices. Draw No Bet is
left out of that risky pass because a refunded draw would leave the slip short.

Every leg the builder offers can be settled from the 90-minute score, so the
track record and live tracker can follow all of them. Corners, bookings and
other statistics markets are never picked: SportyBet's results carry only
scores. The one exception is "three in a row", used only when asked for by
name; its result comes from the order of the goals when the score alone cannot
tell.

**3 goals in a row: No** takes the any-team market first, reads the closest
games before one-sided ones, and leaves out two big clubs meeting. Smaller clubs
meeting in La Liga or Serie A, and big clubs averaging 1.2 goals or fewer, move
up the list; big clubs averaging 2.2 or more move down. The chance shown is
always the book's. The reasons are in `docs/research/betting-notes.md`.

### Tipster codes

`GET /api/feed` returns what is saved; `GET /api/feed/refresh` also looks for new
posts. Refresh is open because the feed limits itself: one round at a time, and
each Telegram page at most every two minutes. Open pages call it.

`GET /api/feed/scheduled` is the same call made by a timer, so posts are found when
no page is open. The timer is an Upstash QStash schedule made in their console
(Request Builder, type Schedule): this address, method `GET`, cron `*/5 * * * *`,
retries `0`. That is 288 of the free plan's 1,000 calls a day.
`.github/workflows/tipster-feed.yml` calls it too, as a spare. Alerts says whether
the timer called in the last 15 minutes.

Each round also looks once more at slips about an hour before their first game:
our edits of punters' slips, and slips kept in My slips. A pick that SportyBet has
closed, or whose side is missing several regulars, gets a replacement code.

- Needs the Upstash database.
- Pictures are read with `GROQ_API_KEY` (model `qwen/qwen3.8-27b`, or
  `GROQ_VISION_MODEL`; free plan about 100 a day). `GEMINI_API_KEY` or
  `OPENROUTER_API_KEY` adds a backup that takes over when Groq is busy or used up.
  The same screenshot is not read twice within two days.
- Phone alerts with the page closed need the three `VAPID_*` keys below. Without
  them, alerts show only while the site is open in a tab.
- `POST /api/feed/subscribe|unsubscribe|subscribed` take a push subscription;
  subscribe also takes `sources`, the punters it is for.
- `GET /api/feed/slip?post=&code=` returns a slip as posted and what each edit did.
- A punter's results are read from their channel about every half hour.
- Channels and target odds are in `FEED_SOURCES` in `tipster-feed.js`.

### Telegram bot

1. In Telegram, open **@BotFather**, send `/newbot` and choose a name.
2. Put the key it gives you in Vercel as `TELEGRAM_BOT_TOKEN` and redeploy.
3. Open `/api/telegram/setup` on the live site once. It points the bot at the site
   and answers with the bot's name.

The bot calls the site's own handlers, so its answers match the page. It needs the
Upstash database (one answer a message, a limit of 10 a minute and 80 a day for
each chat, and the last code each chat was on, kept for a day). Telegram's calls are
checked with a secret made from the bot key. `/alerts on` sends tipster posts to the
chat and needs no `VAPID_*` keys, but the posts still have to be looked for: see
Tipster codes above.

### Live tracker

The **Live** section follows a booking code in play: score, minute, each pick
as winning/losing/won/lost, the book's de-vigged chance and a goals model fitted
to the live markets, and expected final goals. This needs no key (SportyBet).

- `API_FOOTBALL_KEY` (api-sports.io) adds the match centre: statistics,
  timeline, line-ups with ratings, missing players, last 10 and head-to-head.
  Response handling follows the published docs and should be checked once a
  key is set. Without it the match centre falls back to ESPN form where available.
- Push alerts (goals, cards, half/full time, picks) need `VAPID_PUBLIC_KEY`,
  `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (`npx web-push generate-vapid-keys`),
  plus Redis, plus a once-a-minute call to `/api/live/poll` carrying
  `Authorization: Bearer <CRON_SECRET>`. Vercel Hobby cron runs only daily, so
  use an Upstash QStash schedule (`* * * * *`, destination
  `https://<your-app>/api/live/poll`, forward the Authorization header) or a
  Vercel Pro cron. On iPhone, alerts work only after **Add to Home Screen** (iOS 16.4+).
- Endpoints: `GET /api/live/slip?code=`, `GET /api/live/match?eventId=&kickoff=`,
  `POST /api/live/read` (the AI read of the game), `/api/push/key|subscribe|unsubscribe|following`,
  `GET|POST /api/live/poll`.
- Not covered: pressure/momentum charts (licensed data), other sports, card
  picks, and corner markets other than full-match totals.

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

`migrations/0001_manual_tipster_feed.sql` defines the initial SQL schema for
profiles, follows, manual slip posts and their legs, stars, comments and custom
feed filters. It is not wired into the app yet: a database and authenticated
user identity must be configured before social feed routes can safely read or
write this data.

Deployment happens through Vercel's Git integration: every pull request gets a
preview deployment and `main` deploys to production.

GitHub Actions (`.github/workflows/web.yml`) runs `npm run check`, `npm run
lint`, `npm run format:check` and `npm test` on relevant pushes and pull
requests. It does not deploy. Keep the Groq, odds, Redis and cron secrets in
Vercel's environment variables, not in GitHub.

---

## Repository layout

```
worker.js              Worker routes, feed adapters, calculations, prompts
edit.js                Edit my code: value swaps, likely picks only, target odds, old-vs-new scorecard
streak.js              rules for choosing "3 goals in a row: No" games
value.js               the planner: what ₦100 is worth, fewest games for a payout, shared matches
bonus.js               SportyBet's win bonus, read live and checked against real bet slips
team-news.js           injuries and suspensions for a pick, and whether they count against it
draws.js               the draw finder: ranks every draw on sale by its price
nba.js                 NBA picks from two bookmakers' lines, and which games are on sale
public/views.js        the five tabs, opened from the address
public/feed-ui.js      the Feed and Alerts tabs, and the slip panel
public/slip-view.js    a slip as posted, and what an edit did to it
public/punters.js      which punters a person follows
public/tipsters-ui.js  Discover: punters, records and following
public/slips-ui.js     My slips, and same payout with fewer games
public/money.js        what placed bets cost and returned
public/sync-ui.js      move to a new phone
public/slips-state.js  what My slips stores, and what counts as a change
public/index.html      the app shell
public/style.css       red/black theme, motion, layout
public/app.js          client logic: feed, days, research, slip, build
public/img/logo.svg    the shield mark
migrations/            SQL schema for the planned manual tipster feed
scripts/               Node dev server, Groq key checks, manual slip-history import and setup helpers
slip-history.json      record of codes added by hand to the builder track record with scripts/import-slip-history.mjs
slip-history-prep.json de-vigged prices and fixture context for those codes, read before kickoff
vercel-proxy.js        Vercel routing adapter for the API routes
vercel-rate-limit.js   Upstash Redis rate limiters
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
