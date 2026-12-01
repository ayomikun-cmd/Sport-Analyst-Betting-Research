# Sport Analyst Betting Research

Football odds and match-context research tools. The project includes a Cloudflare
Worker web app and a separate Python/Reflex research app; they have different
features, data providers, configuration, and APIs.

> **18+ only.** This software is for research and education, not betting advice.
> Odds and estimates are uncertain, can become stale, and do not guarantee an
> outcome. You can lose your entire stake. Never bet money you cannot afford to
> lose, and follow the laws and age restrictions where you live.

## Screenshots

Screenshots are illustrative snapshots; live fixtures, prices, and page layout
can change.

| Feed (desktop) | Feed (mobile) |
| --- | --- |
| ![Sport Analyst match feed](docs/screenshots/feed-desktop.png) | ![Sport Analyst feed on a mobile-sized screen](docs/screenshots/feed-mobile.png) |

## Applications and features

### Cloudflare Worker web app (`web/`)

This is the football-first web app. It presents a multi-league feed, live
bookmaker prices, de-vigged market probabilities, match research, booking-code
tools, Ask, slip building and trimming, and a browser-local bet record. The
probabilities and prices come from data adapters and calculations; optional AI
provides grounded narration, not independent forecasts.

Highlights:

- Feed by date and competition, with favourite leagues and team badges.
- Research reports for price, form, head-to-head, corners, and explicit data
  gaps.
- Read SportyBet slips for research and read SportyBet or Bet9ja source codes
  for SportyBet conversion; combine/trim tools currently support SportyBet.
  Generate native SportyBet codes for supported selections.
- Combine, audit, and trim supported slips; build a slip from currently
  available SportyBet football markets.
- Ask questions about a fixture or slip, and browse or export the local bet
  record.

The available selections and sources vary by competition. See
[`web/README.md`](web/README.md) for the Worker app's feature limitations,
market rules, and social-feed status. The social-feed migration is only a
schema foundation; social posting and user feeds are not live features.

### Python/Reflex app (`app/`)

The Python app is a separate research workspace with authenticated research,
verified odds snapshots, quote calculations, a fictional sample mode, and
database-backed records. It uses Odds-API.io and optional OpenAI web search,
not the Worker app's SportyBet/ESPN adapters. Its Python service functions are
internal application APIs; there is no supported public Python REST API.

The two applications do not share a database or automatically share saved slips
or research results.

## Quick start: Worker app

Requirements: Node.js 20 or later and npm.

In PowerShell:

```powershell
Set-Location web
npm ci
Copy-Item .env.example .env
npm run dev
```

In macOS/Linux shells, use `cd web`, `npm ci`, `cp .env.example .env`, and
`npm run dev`. Wrangler serves the app at `http://127.0.0.1:8787` by default.
No key is needed to browse available feeds. The optional AI and multi-book
providers require their own credentials. Keep `.env` private; never commit
secrets.

Useful Worker commands, run from `web/`:

```sh
npm test       # Node's built-in test runner
npm run check  # JavaScript syntax checks
npm run deploy # deploy with the configured Wrangler project
```

To deploy, authenticate Wrangler for the intended Cloudflare account and
configure production variables/secrets in the Cloudflare environment before
running `npm run deploy`. Local `.env` values are for local development and are
not automatically uploaded as deployed secrets. Do not deploy from an
unreviewed or untrusted branch.

## Quick start: Python app

Requirements: Python 3.11 or later, a database configured for the installed
Reflex version, and the dependencies in [`requirements.txt`](requirements.txt).

From the repository root, create and activate a virtual environment, install
dependencies, configure the database and required authentication provider, then
start Reflex:

```powershell
py -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
reflex run
```

For macOS/Linux, activate with `source .venv/bin/activate` instead. Configure
the application database and Reflex Enterprise/OIDC provider using the
deployment environment and the settings supported by the installed Reflex
version. The root currently does **not** provide a Python `.env.example` or
automatically load a root `.env`; supply credentials through your shell or
deployment secret manager.

Python test entry points, run from the repository root after installing
dependencies:

```sh
python scripts/test_selections.py
python scripts/test_research.py
python scripts/test_schema.py
python scripts/test_booking_codes.py
```

These are focused Python test scripts, not a configured pytest suite. There is
currently no repository-wide CI workflow or lint/format configuration.

## APIs

### Worker HTTP API

The Worker serves the browser app and same-origin JSON endpoints. Unless stated
otherwise, POST routes accept a JSON object and return JSON. Invalid requests,
provider failures, and unsupported operations return an error response.

| Method and path | Purpose | Common request fields |
| --- | --- | --- |
| `GET /api/health` | Report runtime/provider capability status. | — |
| `GET /api/odds?sport=epl` | Retrieve the selected sport/league's upcoming events and available prices. | `sport` query parameter; use `all` for the combined feed. |
| `POST /api/research` | Research a fixture and return computed price/context with explicit gaps. | `eventId`, `sport` and/or `query`. |
| `POST /api/ask` | Answer a question or route supported slip actions. | `question`; optional `lastCode` supplies slip context. |
| `POST /api/convert` | Parse free-form odds/selections into a normalized conversion/calculation result. | `text`. |
| `POST /api/slip` | Resolve a SportyBet booking code into legs and research. | `code` (or `input`); optional `sport`. |
| `POST /api/convert-code` | Read a SportyBet or Bet9ja source code and attempt to create a SportyBet code. | `code`, `target: "sportybet"`; optional `from`. |
| `POST /api/combine` | Combine up to eight SportyBet booking codes and report duplicate/unavailable legs. | `codes` (array of codes). |
| `POST /api/trim` | Trim a SportyBet slip to a requested combined-odds target/cap. | `code`, `target`; optional `cap: true` to stay at or below target. |
| `POST /api/build` | Build from available SportyBet markets for a date. | target odds, day/date, and optional market preference. |

These endpoints are implementation details of the Worker rather than a versioned
public API contract. Apply same-origin and rate-limit protections when calling
them; do not treat a successful code-generation response as placing a bet. The
public `/convert/<from>-to-<to>/<CODE>` route can initiate code conversion and
create a new SportyBet share code for supported inputs.

### Python service APIs

The Python APIs are importable service functions, not HTTP endpoints. Their
module interfaces may change as the app evolves.

```python
from app.odds_service import catalogues, search_fixtures, fetch_quotes, calculate
from app.research_service import research

books, markets = await catalogues()
fixtures, status = await search_fixtures(start_utc, end_utc)
quotes = await fetch_quotes(fixtures[0])
report = await research([{"role": "user", "content": "Research this fixture"}])
stake_summary = calculate(bankroll="10000", risk="1", stake="", price="2.10")
```

`search_fixtures` accepts an increasing UTC window of at most seven days and
requires live odds credentials. `fetch_quotes` only supports pending
pre-match fixtures and returns source-attributed observations. `calculate`
performs the app's selection/price calculations; consult its current signature
in [`app/odds_service.py`](app/odds_service.py) before integrating it. Calling
`research(..., sample=True)` returns a fixed fictional demonstration report;
it does not fetch live information. Other relevant helpers include quote
parsing and research-result/source normalization in
[`app/research_service.py`](app/research_service.py).

## Configuration and environment variables

### Worker (`web/.env.example`)

Copy [`web/.env.example`](web/.env.example) to `web/.env` for local Wrangler
development. Its values are examples; uncomment only one AI provider preset.

| Variable | Required? | Used for |
| --- | --- | --- |
| `OPENAI_API_KEY` | No | Optional key for the configured OpenAI-compatible narration provider. |
| `AI_BASE_URL` | No | OpenAI-compatible API base URL; the example file sets the default provider. |
| `AI_MODEL` | No | Model name for the configured narration provider. |
| `ODDS_API_KEY` | No | Optional The Odds API fallback/multi-book prices. |
| `ODDS_REGIONS` | No | Regions requested from The Odds API; example default is `uk,eu`. |

### Python (`app/`)

Set these in the process/deployment environment that runs the Python app.
`OPENAI_API_KEY` and `OPENAI_MODEL` are used for optional OpenAI Responses API
research; `OPENAI_MODEL` defaults to `gpt-4.1`. `ODDS_API_IO_KEY` is required
for live Odds-API.io requests. `OIDC_PROVIDER_NAME` supplies the configured
identity provider's display name. Migration tooling also reads
`REFLEX_MIGRATION_DB_URL`, `REFLEX_MIGRATION_MODULE`, and
`REFLEX_MIGRATION_SKIP_MODELS`; these are migration controls, not substitutes
for the app's database or identity-provider configuration. Do not put secrets
in source control or paste them into issues or chat.

## Architecture

```text
web/
  worker.js              Cloudflare Worker routes, data adapters and calculations
  public/index.html      app shell
  public/app.js          browser interactions and API client
  public/style.css       responsive styling
  tests/                 Worker unit/integration tests
  migrations/            initial D1 social-feed schema (not wired into routes)
  wrangler.toml          Worker and asset configuration
  .env.example           local Worker variable template

app/                     Python/Reflex UI and service layer
  odds_service.py        live odds access, validation and calculations
  research_service.py   evidence-backed research and source handling
  models.py              persisted domain schemas
  repositories.py        database persistence functions
scripts/                 Python test and migration helpers
db_migrations/           Python application database migrations
requirements.txt         Python dependencies
```

## Data sources, timestamps, and reproducibility

The apps use live third-party services. The repository does not include a
versioned historical odds dataset, data snapshot archive, automated refresh
scheduler, model-training pipeline, or reproducible backtest. The present
calculations are not a trained predictive model; market-implied probabilities
and AI-written explanations should not be read as calibrated forecasts.

| App | Data | Attribution and access |
| --- | --- | --- |
| Worker | Fixtures and SportyBet prices/slips | SportyBet Nigeria feed and share endpoints, including code lookups and creation. These are external endpoints; the share API is not an official partner integration. |
| Worker | Team badges, schedules, form and match context | ESPN public site API feeds and match summaries. Coverage is not universal; missing context is shown as a gap. |
| Worker | Optional multi-book odds | The Odds API when `ODDS_API_KEY` is configured; available sports, regions, books and markets depend on the provider response and plan. |
| Python | Live fixture and bookmaker quotes | Odds-API.io football events, catalogues and quote endpoints, using `ODDS_API_IO_KEY`. Supported books are determined from the live catalogue. |
| Python | Optional research and sources | OpenAI Responses API with web search; source URLs and research time are represented in the result. The sample mode is fixed and fictional. |
| Worker | Optional narration | An OpenAI-compatible provider configured by `AI_BASE_URL`, `AI_MODEL` and `OPENAI_API_KEY`. Narration is distinct from the Worker-computed prices and probabilities. |

Worker event and context responses use in-memory caches with different,
short-lived durations (the event feed cache is 90 seconds); a cache is not a
timestamped historical archive. Python odds observations record an observation
time and source, and the app labels data older than ten minutes stale. Always
check the displayed observation time, provider, fixture status and market
settlement rules before interpreting a price. External feeds can change, fail,
or be unavailable, so results cannot be regenerated exactly without recording
the original provider response and query time.

For a reproducible future evaluation, preserve source/provider, retrieval time
in UTC, event and kickoff identifiers, market/selection, odds at observation,
and the exact calculation version. Split any future model evaluation by time
before fitting or calibration to avoid temporal leakage. No such evaluation
pipeline is currently implemented.

Use each provider only in ways allowed by its current terms and rate limits.
Publicly reachable endpoints are not automatically licensed for unrestricted
use. No provider affiliation or endorsement is implied.

## Responsible research and limitations

- Prices are snapshots, not guaranteed executable offers. Availability,
settlement rules and prices can change before a bet is placed.
- De-vigging removes an estimated bookmaker margin; it does not create an
  independent probability model. A positive computed edge is not proof of
  value or future profit.
- Research coverage is uneven. Missing line-ups, injuries, referee details,
  league statistics, or provider responses must remain unknown rather than be
  inferred.
- AI output can be incomplete or wrong. Verify important claims against the
  cited provider/source; do not use model narration as a substitute for the
  underlying data.
- The browser bet record is stored locally in that browser. It is not a
  verified betting history, tipster tracker, or server backup.
- No staking method removes the risk of loss. Do not chase losses or treat
  research output as a reason to bet.

## Current quality status

The Worker has a Node test suite and syntax-check command; the Python code has
focused test scripts. The repository does not yet configure CI, Ruff/Black,
ESLint/Prettier, a Python packaging/test runner, scheduled ingestion, or a
model evaluation/backtesting pipeline. These are follow-up roadmap items, not
features to assume are already active.
