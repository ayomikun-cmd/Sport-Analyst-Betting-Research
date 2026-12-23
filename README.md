# Sport Analyst Betting Research

Football odds and match-context research tools. The project includes a Vercel-hosted
web app and a separate Python/Reflex research app; they have different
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

### Web app on Vercel (`web/`)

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
- Combine, audit, and trim supported slips; build from available SportyBet
  football markets or build a quality-filtered shortlist across supported
  sports when no sport is selected.
- Continue conversations about a generated slip and revisit up to 12 saved Ask
  chats in the same browser. All-sport builds require picks spanning at least
  two sports and do not produce a native SportyBet code.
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

Requirements: Node.js 22 or later and npm.

In PowerShell:

```powershell
Set-Location web
npm ci
Copy-Item .env.example .env
npm run dev
```

In macOS/Linux shells, use `cd web`, `npm ci`, `cp .env.example .env`, and
`npm run dev`. A small Node dev server serves the app at `http://127.0.0.1:8787`.
No key is needed to browse available feeds. The optional Groq (`GROQ_API_KEY`) and multi-book
providers require their own credentials. Keep `.env` private; never commit
secrets.

Useful Worker commands, run from `web/`:

```sh
npm test       # Node's built-in test runner
npm run check  # JavaScript syntax checks
npm run lint   # ESLint
npm run format:check # Prettier formatting check
npm run check-ai     # confirm the Groq key and model respond
```

The web app deploys only through Vercel's Git integration (Root Directory
`web`): pull requests get preview deployments and `main` goes to production.
Set production variables in the Vercel project; local `.env` values are not
uploaded. Do not deploy from an unreviewed or untrusted branch.

## Quick start: Python app

Requirements: Python 3.11 or later, a database configured for the installed
Reflex version, and the dependencies in [`requirements.txt`](requirements.txt).

From the repository root, create and activate a virtual environment, install
dependencies, copy the Python environment template, configure the application
database and required authentication provider, then start Reflex:

```powershell
py -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
Copy-Item .env.example .env
reflex run
```

For macOS/Linux, activate with `source .venv/bin/activate` and copy with
`cp .env.example .env`. The Reflex config loads this local file; environment
variables already set by the shell or deployment take precedence. Configure the
application database and Reflex Enterprise/OIDC provider using the settings
supported by the installed Reflex version. Do not commit populated `.env` files.

Run the Python unit tests from the repository root after installing
development dependencies (includes the runtime requirements):

```powershell
python -m pip install -r requirements-dev.txt
python -m unittest discover -s tests/python -p "test_*.py"
python -m ruff check app tests/python scripts/evaluate_predictions.py rxconfig.py
python -m black --check app tests/python scripts/evaluate_predictions.py rxconfig.py
```

These are focused `unittest` cases, not a configured pytest suite. GitHub
Actions runs the Python tests, Ruff, and Black checks in the Python workflow;
the Worker workflow runs syntax, ESLint, Prettier, and Node test checks.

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

Worker JSON request bodies must be objects and are limited to 4 KiB. `/api/health`
reports whether the API, AI, and public-conversion rate-limit bindings are
available. Treat a missing binding as a deployment configuration issue rather
than assuming the route is protected. Odds responses expose the provider-cache
capture time as `updated` and on each event as `oddsUpdated`; these are snapshot
times, not response-generation times.

### Python service APIs

The Python APIs are importable service functions, not HTTP endpoints. Their
module interfaces may change as the app evolves.

```python
from app.services.odds_service import (
    calculate,
    catalogues,
    fetch_quotes,
    search_fixtures,
)
from app.services.research_service import research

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
in [`app/services/odds_service.py`](app/services/odds_service.py) before integrating it. Calling
`research(..., sample=True)` returns a fixed fictional demonstration report;
it does not fetch live information. Other relevant helpers include quote
parsing and research-result/source normalization in
[`app/services/research_service.py`](app/services/research_service.py).

## Configuration and environment variables

### Worker (`web/.env.example`)

Copy [`web/.env.example`](web/.env.example) to `web/.env` for local
development. Its values are examples; set the same names in Vercel for deploys.

| Variable | Required? | Used for |
| --- | --- | --- |
| `GROQ_API_KEY` | No | Groq API key (console.groq.com, free tier) for research narration and Ask. Without it the computed numbers still work. |
| `GROQ_MODEL` | No | Groq model override; defaults to `openai/gpt-oss-120b`. |
| `GEMINI_API_KEY` | No | Google AI Studio key (free tier). When set, Gemini is tried first and Groq takes over when it is busy. `GEMINI_MODEL` overrides the default `gemini-flash-latest`. |
| `OPENROUTER_API_KEY` | No | OpenRouter key; last free backup. `OPENROUTER_MODEL` overrides the default `openrouter/free`. |
| `AI_PROVIDERS` | No | Custom provider order, e.g. `groq,gemini,openrouter`. Default: Gemini, Groq, Groq fallback, OpenRouter. |
| `CRON_SECRET` | Vercel only | Lets Vercel's daily cron call `/api/tipsters/refresh`. |
| `ODDS_API_KEY` | No | Optional The Odds API fallback/multi-book prices. |
| `ODDS_REGIONS` | No | Regions requested from The Odds API; example default is `uk,eu`. |
| `UPSTASH_REDIS_REST_URL` | Vercel (required) | HTTPS REST endpoint for the distributed Vercel rate limiter. |
| `UPSTASH_REDIS_REST_TOKEN` | Vercel (required) | Upstash bearer token for rate-limit commands; store in Vercel settings, never source control. |

For Vercel, configure the project root as `web/`, create an Upstash Redis
database, and set both Upstash variables in each Vercel environment. The
adapter protects the existing API, research/action, and public-conversion
routes with 120/10/20 per-minute limits.
Application API and conversion routes fail closed with HTTP 503 when Redis is
missing or unavailable; `/api/health` reports whether limiters are configured.
See [`web/README.md`](web/README.md#deploy-the-web-app-to-vercel) for setup and
preview instructions. The separate Python/Reflex app is not part of this
deployment and should remain on a WebSocket-capable host.

### Python (`.env.example`)

Set these in the root `.env` file during local development, or in the process/
deployment environment. The root template lists variables used by the app and
its migration tooling.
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
  worker.js              Worker routes, data adapters and calculations
  public/index.html      app shell
  public/app.js          browser interactions and API client
  public/style.css       responsive styling
  tests/                 Worker unit/integration tests
  vercel-proxy.js        Vercel routing adapter for Worker endpoints
  vercel-rate-limit.js   Upstash Redis fixed-window rate limiters
  vercel.json            Static output and Vercel route matching
  migrations/            initial D1 social-feed schema (not wired into routes)
  scripts/dev-server.mjs local Node dev server (no Vercel CLI needed)
  .env.example           local Worker variable template

app/
  pages/                 Reflex page components
  components/            reusable Reflex UI components
  states/                UI state and event handlers
  services/              Python provider access, research and calculations
  analytics/             validated prediction records and temporal evaluation
  models.py              persisted domain schemas
  repositories.py        database persistence functions

tests/
  python/                Python service and schema unit tests

scripts/                 standalone project checks and utilities
  evaluate_predictions.py offline model/market evaluation CLI
db_migrations/           Python application database migrations
requirements.txt         Python dependencies
rxconfig.py              Reflex application configuration
```

The Worker keeps its frontend under `web/public/` and its HTTP/API backend in
`web/worker.js`. Provider adapters and analytics are still co-located in that
Worker entry point; extracting those modules is a separate follow-up so the
deployed entry point and runtime behavior remain stable during this step.

The Python UI is grouped under `app/pages/`, `app/components/`, and `app/states/`.
Its provider, research, and calculation services are grouped under
`app/services/`; database models and repositories remain at the app package
root to preserve Reflex and migration imports.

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
| Worker | Optional narration | Groq's chat completions API, configured by `GROQ_API_KEY` (and optionally `GROQ_MODEL`). Narration is distinct from the Worker-computed prices and probabilities. |

Worker event and context responses use in-memory caches with different,
short-lived durations (the event feed cache is 90 seconds); the Worker labels
odds snapshots older than ten minutes stale and retains the last same-league
snapshot with a retry option if refresh fails. A cache is not a timestamped
historical archive. Python odds observations preserve both the
provider's `observed_at` and the app's `collected_at` in UTC, plus provider
attribution; historical/manual records without a trustworthy collection time
keep it null. The Python UI labels quotes older than ten minutes stale. Always
check the displayed observation time, provider, fixture status and market
settlement rules before interpreting a price. Existing Python databases need
the additive `db_migrations/versions/91dc2b58a4ef_add_quote_collection_timestamp.py`
migration applied before deploying code that reads `collected_at`.

### Reproducible model evaluation

The repository includes an offline evaluation harness, not a training system.
It does not train or claim a calibrated forecast model. Supply one JSON record
per event/market/outcome/model version, with the predicted probability and a
de-vigged market baseline, settled result, model/feature source attribution,
and UTC prediction, collection, kickoff and settlement timestamps. The
evaluator validates the records; splits events chronologically by prediction
time (60% train, 20% validation, 20% held-out test by default); evaluates one
market/outcome and one prediction per event; and purges training/validation
labels that were not settled before the next split began. It reports Brier
score and log loss against the market baseline on each split, plus equal-width
calibration bins and 95% Wilson intervals for observed outcome rates. Lower
Brier/log loss is better; train metrics are diagnostic, validation is for
model selection, and test is the held-out comparison.

Run it from the repository root:

```powershell
python -m scripts.evaluate_predictions path\to\predictions.json
```

The JSON input must be an array. Every item requires `event_id`, `market_key`,
`outcome_key`, `kickoff_at`, `predicted_at`, `settled_at`, `collected_at`,
`probability`, `market_probability`, `won`, `model_version`,
`source_provider`, `source_url`, `outcome_source_provider`, and
`outcome_source_url`. Timestamps must include a timezone; prediction and
collection must precede kickoff, and settlement must not precede kickoff.
Example:

```json
{
  "event_id": "provider-event-123",
  "market_key": "match-result",
  "outcome_key": "home",
  "kickoff_at": "2030-08-01T15:00:00Z",
  "predicted_at": "2030-08-01T12:00:00Z",
  "settled_at": "2030-08-01T17:05:00Z",
  "collected_at": "2030-08-01T11:58:00Z",
  "probability": 0.48,
  "market_probability": 0.45,
  "won": true,
  "model_version": "goals-v1",
  "source_provider": "Licensed historical odds provider",
  "source_url": "https://provider.example/odds",
  "outcome_source_provider": "Official competition results",
  "outcome_source_url": "https://competition.example/results"
}
```

The example is illustrative, not a real observation. Evaluate one
market/outcome at a time and do not mix multiple snapshots from the same event;
this keeps the reported event-level Wilson intervals interpretable. The
repository does not yet contain a licensed historical dataset or a persistent
automated ingestion/refresh scheduler; live app refresh is on demand, while
the Worker's short-lived memory caches are not an archive. Consequently, no
meaningful backtest or model-performance claim is published.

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
focused `unittest` coverage. GitHub Actions runs both language workflows.
Ruff/Black and ESLint/Prettier enforce selected static checks and formatting;
there is no Python packaging/test runner, licensed historical data, or
scheduled ingestion. The evaluation harness is not a trained model or a
backtest until representative source data is collected and evaluated.
