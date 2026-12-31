# Tare

This repository is public. Never add personal data, including real weight, food or health data. Fixtures use made-up people. Never commit secrets; supply them through environment variables.

Personal names and hosts are checked by gitleaks on pushes and same-repo PRs with a custom rule kept in the `TARE_GITLEAKS_TOML` secret. Fork PRs and Dependabot runs use default rules only; main re-checks after merge. To locate a finding locally, run `gitleaks git . --config <path-to-config> --redact -v`. Without the config, run `gitleaks git . --redact -v` for default rules only.

Use TypeScript only.

## Merging

- When a pull request is ready, reviewed and green, the repository owner queues it with `@mergifyio queue`.
- A push takes the pull request out of the queue. Push first, then queue it again.
- Changes under `.github/` cannot be queued. Read them, then merge them by hand.

## Tests

Fewer tests that catch real breakage beat many small ones. Extend an existing test when it covers the same behavior.

- Add a test only when you can name what a person would notice if it broke, such as sign-in, access to another person's data, lost or changed data, money spent, or a main screen or action. Every SQL query still needs a test against a real migrated SQLite database.
- Run tests with `node --test`. See each new test fail with the app code broken, then restore the code.
- Use one table test for inputs that share a check. Do not test wording, styling, class names, internal calls, or cases that cannot happen in use.
- Do not add browser tests. Remove tests for behavior removed or replaced in the same pull request.

## Layout

- `packages/engine`: Node + Hono backend.
- `packages/nutrition`: nutrition record, unit conversion and storage mapping; pure functions, never opens the database.
- `packages/engine/src/db.ts`: the only module that opens the SQLite driver; it also runs migrations.
- `packages/engine/migrations`: schema in numbered `.sql` migrations.
  Start table rebuild migrations with `-- tare:rebuild` on the first line to disable foreign keys before the transaction and check them before commit.
- `packages/engine/src/queries`: queries in `.sql` files with TypeSQL-generated types.
- `apps/*`: application workspaces.
- `apps/web`: React app shell, built by Vite and served by the engine.

SQLite only. No ORM. Kysely (a query builder) is allowed only for a query built at runtime from many optional filters. Parameters only: never insert values into SQL strings. Commit generated query files and regenerate them after changing SQL or migrations.

## Commands

Use Node 22 (at least 22.18) and pnpm 11.2.2. Run these from the repository root:

- Install: `pnpm install`
- Build web assets and typecheck the engine: `pnpm build`
- Lint and format check: `pnpm lint`
- Apply formatting: `pnpm format`
- Typecheck all workspaces: `pnpm typecheck`
- Test all workspaces: `pnpm test` (runs `node --test`)
- Regenerate query types: `pnpm generate`
- Run engine: optionally copy `.env.example` to `.env`, or set environment variables, then `pnpm --filter @tare/engine start`
- Health check: `curl -s localhost:3000/health`
- Container deployment: see [docs/deploy.md](docs/deploy.md).
- Grocy provisioning smoke (disposable Grocy only): see the Grocy section of [docs/deploy.md](docs/deploy.md).
- Weekly API drift check: `node packages/engine/scripts/api-drift-check.mts`; update `packages/engine/scripts/api-drift-baselines.json` in a reviewed PR after checking vendor changes.

Biome handles linting and formatting for the workspace. TypeScript runs in strict mode. Node strips TypeScript types directly, so the engine has no build step or type-stripping flag. Only `apps/web` is built with Vite.

## Configuration

`TARE_GROCY_URL`, `TARE_GROCY_API_KEY` and `TARE_GROCY_USERNAME` enable Grocy together. Values are trimmed; empty counts as unset. Partial configuration or an unknown Tare username prevents startup. The URL accepts a root or `/api` path, with an optional trailing slash. HTTP requires a private or loopback IP literal or a single-label service hostname; other hosts require HTTPS. Requests use a 30-second deadline, a 1 MB response limit and no redirects. Only the configured owner can use the client. Consume is never retried automatically. Only HTTP 400 with a known pre-write refusal message is rejected; other unconfirmed dispatched consumes are uncertain. Provisioning writes (units, locations, products, barcodes and stock adds) are also sent once; only a unique name or barcode collision, or a stock add to a missing product, is rejected, and other unconfirmed writes are uncertain. They require Grocy 4.7.1. Error output is withheld when even the fixed fallback contains the API key. `TARE_GROCY_PUBLIC_URL` is the optional browser address of the Grocy UI, returned only to the owner for the pantry view's link; it accepts HTTP or HTTPS without credentials, query or fragment and requires the other Grocy settings.

`DATABASE_URL` is required and is a SQLite file path, or `:memory:` for an ephemeral database. Surrounding whitespace is trimmed. Relative paths resolve from the engine process working directory (`packages/engine` when using the workspace command). Parent directories are created automatically. Startup applies migrations before listening. File databases use WAL; every connection sets a 5000 ms busy timeout.

`PORT` defaults to `3000` and must be an integer from 1 to 65535. `.env.example` lists the configuration variables with safe local values. The startup command loads the root `.env` file if it exists; process environment variables can override it. Set the required variables in the process environment when running without a file.

TypeSQL generation uses an ignored local database at `packages/engine/data/typesql.sqlite`. Biome formats generated code and permits the generator's explicit `any` type in query output.

`TARE_TIMEZONE` sets the install's IANA timezone for scheduled jobs (default: `UTC`) independently of the process `TZ`. Invalid or empty values prevent startup.

`TARE_TARGET_WEEKDAY` sets the weekly target recompute day at 3:00 AM in `TARE_TIMEZONE` (default: `monday`). It accepts the seven English weekday names, trimmed and case-insensitive. Empty counts as unset; invalid values prevent startup.

Adaptive TDEE settings treat empty values as unset:

- `TARE_TDEE_WINDOW_DAYS`: window length, default 28, integer from 14 to 90.
- `TARE_TDEE_ENERGY_DENSITY`: kcal per kg, default 7700, from 5000 to 10000.
- `TARE_TDEE_MIN_SIGNED_DAYS`: minimum signed days, default 14.
- `TARE_TDEE_MIN_WEIGH_IN_DAYS`: minimum weigh-in days, default 8.
- `TARE_TDEE_MIN_SPAN_DAYS`: minimum elapsed days, default 14.
- `TARE_TDEE_DEFAULT_RANGE`: estimated intake range, default 0.25, from 0 to 0.9.

Each minimum must be an integer from 1 to the configured window length. Invalid settings prevent startup and name the variable.

Body card why-lines compare a signal with its recent baseline; empty values count as unset and invalid values prevent startup:

- `TARE_WHY_BASELINE_DAYS`: baseline length before the day, default 28, integer from 14 to 90.
- `TARE_WHY_MIN_BASELINE_DAYS`: days of that signal needed, default 14, integer from 2 to the baseline length.
- `TARE_WHY_DEVIATIONS`: standard deviations from the baseline mean, default 1, from 0.1 to 5.
- `TARE_WHY_HRV_PERCENT`: HRV change also needed, default 10, from 0 to 100.
- `TARE_WHY_LATE_HOURS`: a workout ending this close to sleep counts as late, default 4, integer from 1 to 12.
- `TARE_WHY_LATE_MINUTES`: shortest workout that counts as late, default 30, integer from 1 to 240.

`TARE_PUBLIC_URL` accepts an HTTP or HTTPS URL. An HTTPS install must set it to enable the `Secure` flag on session cookies. Empty or unset leaves `Secure` off.

`TARE_SESSION_DAYS` sets the absolute session lifetime in days (default: `30`, integer from 1 to 365). Empty counts as unset.

`TARE_BACKUP_DIR` enables daily backups at 3:00 AM in `TARE_TIMEZONE`. Empty or unset disables backups. Relative paths resolve from the engine process working directory. The backup folder must be outside the database folder; startup rejects the database folder itself and its subfolders. Use separate storage to protect against loss of the data volume. Each copy is marked; startup on a restored copy turns pending and sending pantry requests uncertain, and every startup turns sending requests uncertain.

`TARE_BACKUP_KEEP` sets the number of backup copies to keep (default: `7`, integer from 1 to 365). Surrounding whitespace is trimmed; empty counts as unset. Copies use `tare-<compact UTC timestamp>.sqlite`; retention leaves other files alone.

`TARE_ACCESS_TEAM_DOMAIN` is the Cloudflare Access HTTPS origin, with no path or trailing slash. Set it with `TARE_ACCESS_AUD` to use Access; leave both unset for password login. Switching a populated install between modes is unsupported.

`TARE_ACCESS_AUD` is the Access application's audience tag. Setting only one Access option prevents startup.

`TARE_MCP_ALLOWED_ORIGINS` is a comma-separated list of HTTP or HTTPS origins with no path. Entries are trimmed, and invalid entries prevent startup. If empty or unset, it allows only MCP requests without an `Origin` header.

`TARE_ADMIN_ACCESS_EMAIL` creates the first administrator in Access mode with `TARE_ADMIN_USERNAME`. Emails are trimmed and lowercased. Access mode uses no administrator password; fallback mode requires `TARE_ADMIN_PASSWORD`.

`TARE_USDA_API_KEY` enables USDA FoodData Central lookups; it is trimmed, and empty or unset skips USDA.

`TARE_VISION_PROVIDER`, `TARE_VISION_MODEL` and `TARE_VISION_API_KEY` enable meal photo estimates. Set all three or leave all three unset. Values are trimmed, and empty counts as unset. The provider is `anthropic` or `google`, and the model ID accepts ASCII letters, digits, dots, underscores and hyphens.

`TARE_ORDER_MODEL_BASE_URL`, `TARE_ORDER_MODEL` and `TARE_ORDER_MODEL_API_KEY` configure order-email parsing through an OpenAI-compatible model. Set all three or leave all three unset. Values are trimmed; empty values count as unset. The base URL must use HTTP or HTTPS and may include a path, but not credentials, a query or a fragment. A keyless local endpoint requires a placeholder API key. With no model configured, the parser returns `no_model` for the engine to turn into a question.

`TARE_AGENT_MODEL_BASE_URL`, `TARE_AGENT_MODEL` and `TARE_AGENT_MODEL_API_KEY` configure the grocery agent and food chat turns through an OpenAI-compatible chat endpoint. In food chat, what the person types, the saved food names, brands, servings and nutrition a search finds, the names of meals on hand and whether their nutrition is known, the restaurants of saved foods, and the place, dish, calorie range and share of a shared dish go to the chat provider. Food chat also sends current grocery line names for the pantry owner and can start a draft grocery list. Grocery chat can send saved food results to the provider. Set all three or none. Values are trimmed and empty values count as unset. The base URL accepts HTTP or HTTPS with no credentials, query or fragment. A keyless local endpoint needs a placeholder key. `TARE_AGENT_MODEL_REASONING_EFFORT` is optional (`none`, `minimal`, `low`, `medium` or `high`). Both chats send it as `reasoning_effort` when using the server's model settings.

`TARE_OFF_USER_AGENT` must follow `AppName/Version (ContactEmail)`; leaving it empty or unset disables Open Food Facts requests.

`TARE_ACTIVITY_CREDIT` sets when Oura activity counts toward the day's target: `same-day` (default) syncs Oura every hour, and `next-day` syncs at 7:00 AM in `TARE_TIMEZONE`. It is trimmed and case-insensitive; empty counts as unset, and other values prevent startup.

`TARE_ACTIVITY_BONUS_CAP` limits the daily activity bonus in kcal (default: `500`, integer from 1 to 2000). Empty counts as unset; invalid values prevent startup.

`TARE_OURA_CLIENT_ID`, `TARE_OURA_CLIENT_SECRET` and `TARE_OURA_REDIRECT_URL` configure the install's Oura application. Set all three or leave all three unset; values are trimmed and empty values count as unset. The redirect URL must be an absolute HTTP or HTTPS URL without a fragment. `TARE_OURA_TOKEN_KEY` is canonical base64 for 32 bytes and encrypts stored Oura tokens; a malformed value prevents startup, and a missing value allows startup but prevents new connections. Back up the key separately from the database. Setup: `docs/oura.md`.

`TARE_SECRETS_KEY` encrypts saved chat keys. It is optional and must be canonical base64 for 32 bytes when set. A malformed value prevents startup. Keep it separate from database backups.

`TARE_MQTT_URL` enables the Home Assistant publisher. It accepts an `mqtt` or `mqtts` URL with no credentials or path; empty or unset disables it. `TARE_MQTT_USERNAME` and `TARE_MQTT_PASSWORD` are optional and must be set together. `TARE_HA_DISCOVERY_PREFIX` (default `homeassistant`) and `TARE_HA_STATUS_TOPIC` (default `homeassistant/status`) are set independently and must be topics without wildcards. Values are trimmed; empty counts as unset; invalid values prevent startup. A broker that is down does not block startup. Device ids use an install id stored in the database, so a copied database shares it. The bulk importer refuses to run while the engine answers its health check on `PORT`; stop the engine, import, then start it to publish the imported values.

`TARE_SCALE_USERS` is a JSON map of scale users to Tare usernames, for example `{"alex":"alex"}`, and enables scale weigh-ins from `<TARE_SCALE_TOPIC>/<scale user>` (default topic `scale/body-composition`). It requires `TARE_MQTT_URL`; keys are single topic levels other than `status`, and usernames must exist and be distinct. Empty or `{}` counts as unset; invalid values prevent startup.

`TARE_WATER_USERS` maps a water topic name to a Tare username under the same rules, and enables bottle drink lists from `<TARE_WATER_TOPIC>/<name>` (default topic `water/drinks`).

`TARE_ORDER_EMAIL_SERVICES` is a JSON map of service names to `senders` and `dkim_domains` arrays, for example `{"kit-a":{"senders":["orders@kit-a.example.com"],"dkim_domains":["kit-a.example.com"]}}`. Empty or unset holds all incoming emails as unverified. Names use lowercase letters, digits and hyphens (1 to 40 characters). Each service needs at least one sender or domain. Addresses and domains are lowercased; duplicate senders and cross-service domain overlap prevent startup. Accepted DKIM domains must be controlled by the service, never shared mail provider domains.

Product data from [Open Food Facts](https://world.openfoodfacts.org/) is licensed under the [Open Database License (ODbL)](https://opendatacommons.org/licenses/odbl/1-0/). Attribute Open Food Facts when using its data; ODbL share-alike terms apply to derived databases.

`TARE_ADMIN_USERNAME` and the mode's administrator credential create the first administrator in the install timezone. The system reads them only while the database has no users, and you can remove them after the first start. The username is trimmed; the password is kept exactly as set.

Keep comments short and focused on why. Use descriptive identifiers, never single-letter names. Keep personal data and secrets out of logs as well as source and fixtures.

## Known TypeSQL gaps

TypeSQL CLI 0.24.0 generates these queries without error but loses result types:

- LEFT JOIN: generated `LeftJoinResult.name` is `string`; an unmatched row returns `null`. Use the `left-join.mts` wrapper with `string | null`.
- `json_extract`: generated `JsonResult.name` is `any | null`; callers lose type checking. Use the `json.mts` wrapper with `unknown` and narrow the result before using it.
- Composite primary key insert: generated `InsertDayParams.user_id` permits `null` although `days.user_id` is NOT NULL. Callers must pass a number. The schema test uses a non-null owner type and verifies that SQLite rejects NULL.
- CHECK-constrained text: generated job status fields widen to `string` with the core schema present. Keep generated output unchanged and narrow statuses at the call site when a union is needed.

Both wrappers and their SQL files live in `packages/engine/test/compat/`, outside the generated set. Other compatibility shapes use generated functions. For future queries built at runtime from many optional filters, Kysely is allowed, as stated above.

`src/queries/compat/` and the compat fixture are test-only, never import them from engine code, and generation also loads `test/fixtures/typesql-compat.sql`, a test-only schema that is not a migration.

SQLite RETURNING row order is unspecified; callers sort the returned rows if they need an order.
