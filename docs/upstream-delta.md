# Intentional SHark upstream delta

SHark is a personal, noncommercial fork of Hark pinned initially at
`0c0d4e3de0752ee91d2a17dee83a313f6863d6a8`. Keep this delta narrow when reviewing upstream
changes.

## Deliberate differences

- Product-facing name, private origin, icon, legal language, and operator documentation use SHark.
- Apple, Expo, App Store Connect, OAuth, push, App Group, and extension identities are
  operator-owned.
- Apple is the only authentication provider. A normalized exact-email allowlist is a current
  authorization boundary for sessions and every durable credential.
- Removing an address offboards access without deleting account data. Permanent deletion is
  separate.
- The commercial/billing runtime, Autumn integration, public marketing, pricing, Google sign-in,
  metering, checkout, and portal surfaces are absent.
- One fixed self-hosted entitlement enables multiple devices, routing, interactions, and Live
  Activities. Abuse limits are 300 requests per service per minute and 1,500 per account per minute.
- Human-facing pages, docs exports, source links, private assets (`/assets/*`, `/ogimage.png`),
  and the team invite preview require an admitted session. Besides `/api/health`, anonymous
  responses are limited to public infrastructure and static handoff content, none of which returns
  account content:
  - public signing keys (`/.well-known/jwks.json`) and the MCP OAuth endpoints, listed with what
    each one exposes in the MCP section below;
  - `POST /api/devices/unregister` accepts a registration-specific proof without a session and
    reveals no device or account state. Rate and body limits are in [operations](./operations.md);
  - the Apple app-site association (`/.well-known/apple-app-site-association`) and the static
    SSHuv handoff page (`/conversation/v1/:reference`), which never looks up, echoes, or logs the
    reference (`routes/sshuv-handoff.ts`);
  - the service worker, PWA manifest, and explicit app icons (`PUBLIC_APP_ASSETS` in `static.ts`:
    `/sw.js`, `/favicon.png`, `/app-store-icon.png`, `/manifest.webmanifest`,
    `/apple-touch-icon.png`, and the three named PWA icons under `/icons/`). No wildcard icon
    directory is public.
- Production uses the `shark-prod` deployment, attested immutable GHCR digests,
  1Password-fed secrets, exact-schema SQLite checkpoint validation, encrypted Restic snapshots,
  and operator promotion with no GitHub VM credential.
- The `expo-widgets` patch is retargeted to the current SDK 57 patch line and keeps
  `https://shark.shuv.dev/api/live-activity-interactions/` as the Live Activity response
  endpoint. Do not copy Hark's `hark.ryan.ceo` URL from upstream patches.
- Delivered notification withdrawal fans out silent commands to Expo, web push, and macOS.
  Upstream Hark is iOS-only. SHark also cancels a still-pending interaction, projects
  `withdrawn` / `withdraw_partial` through the durable inbox, and synchronizes read state between source rows and `inbox_item.readAt`. Notification Center removal remains best effort.
- Coding-agent permission bridges (`sharkctl permissions`) are ported from Hark with SHark names
  and paths: LaunchAgent `dev.shuv.shark-permission-bridge`, state under
  `~/Library/Application Support/SHark/permission-bridge`, and no Hark artwork URLs. Setup and
  doctor resolve required scopes in-process because public `auth status` stays metadata-stripped.
  OpenCode V2 discovery is a local helper rather than `@opencode-ai/client`.
- Accepted CLI behavior delta: with `sharkctl notify ask --wait --timeout X` and no explicit expiry
  (`--expires-in` flag or `stdin.expiresIn`), sharkctl derives the interaction expiry from the wait
  timeout, clamped to the server range of 30 seconds through 24 hours (8 hours for an effective
  Live Activity keyed on the flag or `stdin.presentation === "live_activity"`). Upstream Hark
  defaults the expiry to 15 minutes in that case. Explicit expiry still wins, `--poll` behavior is
  unchanged, and a stderr warning fires when the wait timeout exceeds the effective expiry.
- The supported `sharkctl/client` import shares the CLI's request/error primitives with local
  integrations. The package exports only `./client` and `./package.json`; previously possible,
  unsupported deep source imports are no longer externally resolvable. The CLI executable is
  unchanged. A separate protected-file loader ignores ambient token/API overrides, rejects a
  conflicting `HARK_CONFIG`, and requires an explicit mode-0600 config and HTTPS origin (HTTP
  loopback is allowed for local testing). Interactive CLI config precedence is unchanged.
- SHark iOS optionally forwards default notification taps to an operator-configured SSHuv HTTPS
  prefix ending in `/v1/`, with a bounded opaque reference. It is disabled without that build
  setting. Other notification taps keep inbox-first routing, and action responses keep the durable
  reply queue. Cold/warm duplicate default-tap callbacks are coalesced. See
  [the handoff candidate and physical gates](agent-reply-routing/ios-handoff.md).
- SHark iOS intentionally drops notification taps while signed out (matching upstream); only team invites persist `PENDING_JOIN_CODE_KEY` across sign-in.

- The private `@hark/shark-broker` package adds `sharkd`, a versioned trusted local API, protected
  SQLite outbox/recovery, and user-service definitions. Its staged adapter supports the verified
  shuvcode/OpenCode v2 protocol only; Codex/Claude fail closed. This adds no harness-aware server
  state and changes no SHark API or credential boundary. See [broker setup and limits](../packages/shark-broker/README.md).

- Web apps and signed passes are ported from upstream Hark `8e14ede`/`a84813a` with the
  upstream project link and apps home screen, retaining the SHark font and theme: `app` and `app_signing_key` tables,
  nullable `app_id` on `event` and `agent_notification`, `/api/agent/apps`, `/api/apps`, the
  anonymous `/.well-known/jwks.json`, `sharkctl apps` and `notify --app`, and the iPhone web view.
  The JWT `typ` `hark-pass+jwt` and the `app_` id prefix stay as protocol identifiers.
- The board (`/board`, `/api/board`, `/api/agent/board`, `sharkctl board`) is fork-only: four
  `board_*` tables, `board:read`/`board:write` scopes, a per-user server-sent event stream, and a
  callback worker beside the interaction one. Upstream tables are referenced, never altered. No
  token scope can answer an ask; answers come only from an admitted same-origin session.
- Integration 2026-10-08 merges upstream `d9237a9` as a real second parent, superseding the
  earlier selective-port-only policy. The website visual redesign is excluded. Existing migrations
  `0000` through `0022` remain byte-for-byte unchanged; all missing upstream schema changes are
  consolidated into additive `0023_upstream_project_inbox` against SHark's actual schema.

## Full upstream integration, 2026-10-08

Included: project grouping, full notification bodies and summaries, markdown/link rendering, read
state and opaque mark-all-read boundaries, pending prompts and activity history, app metadata and
apps-as-home navigation, alternate icons, modular standard and interactive Live Activity layouts,
service/device/app/token management APIs and CLI commands, fixed-entitlement lookup, and authenticated
OpenAPI. The original durable inbox and board remain accessible. Project inbox read state is synced
both ways, including interactive webhook deliveries and lazily materialized durable rows.

Deliberate merge resolutions:

- Keep the existing website client, CSS, public assets, private shells, marketing removal, and
  private documentation surfaces. Server/API code under `apps/website` is included because the
  iOS and CLI functionality depends on it.
- Keep SHark names/artwork, adaptive red/navy theme, Apple-only allowlist auth, operator signing and
  bundle configuration, version/build settings, local analytics, deployment/backup tooling, broker,
  and newer dependency/Expo patch versions. Do not import upstream broadcast or product analytics.
- Add alternate icons using the SHark mark, not upstream solid-color icons. The old solid-color
  generator is excluded; `brand:generate` owns every generated icon.
- Keep multi-platform delivery and withdrawal, HTTP(S)-only tap destinations, SSHuv handoff,
  durable inline replies, late Live Activity token replay/diagnostics, and existing wait/expiry
  semantics. Agent withdrawal uses the same claim/rollback/idempotent lifecycle as webhook withdrawal.
- Keep transport-time push fitting: one oversized target must not prevent other transports from
  settling. Long bodies remain intact in storage and summaries feed push previews.
- Keep stable JSON CLI output (upstream human-readable app output is not adopted), native protocol
  identifiers, `sharkctl` package location, and the `skills/shark` skill.
- OpenAPI requires an admitted API credential. Billing returns the fixed self-host entitlement.
  Token management cannot mint credentials, agent scopes cannot answer prompts or approve app consent.

This branch is an integration candidate. Automated validation does not establish physical iPhone
rendering, notification removal, app-icon switching, or production readiness. Validation: 734 automated tests passed (2 existing broker tests skipped), workspace type checks,
production build, iOS Hermes export, lint (one existing optional-chain warning), and deterministic
brand checks passed. Existing migration files and website frontend were verified unchanged.

Native app rebuilding
is required for the new alternate-icon plugin. Deploy and device acceptance remain separate work.

## Teams and on-call integration, 2026-10-09

Merges upstream through `86fecac` (teams, invites, team apps, on-call groups, rotations,
overrides, escalating pages, page acknowledgement from the Lock Screen). `d9237a9` is recorded as
an ancestor because the 2026-10-08 integration landed as a squash.

Deliberate merge resolutions:

- Upstream's `0021_teams_oncall` is not adopted: it collides with SHark's `0021` and rebuilds
  `agent_notification` against upstream's schema. The same tables are authored as additive
  `0024_upstream_teams_oncall` against SHark's schema. Its `agent_notification` rebuild copies
  `rowid` (project-inbox read cursors depend on it), drops the durable inbox triggers first and
  recreates them afterwards, and lets the insert trigger materialize token-less notices (team
  invites, shared apps) with `source_name`.
- No seat billing: `team-billing.ts` reports a free, unlimited plan. The seat-limit error contract
  and client notices are removed along with seat pricing UI, docs, and the pricing page.
  The team billing checkout and portal routes are removed rather than stubbed because no SHark
  client ever called them, so there is no client protocol dependency to preserve.
  Team membership still requires an allowlisted Apple sign-in.
- Join links use `shark://join/<code>`; the iPhone app also accepts legacy `hark://join` links.
  The website `/dashboard/teams/:id` and `/join/:code` shells sit behind `requireAuth`.
- Upstream analytics (`trackAppEvent`), Google sign-in, and App Store links are not imported.
- The board and SHark scopes are kept alongside the new `teams:*` and `oncall:*` scopes, which are
  added to the default `sharkctl` login. Existing tokens must log in again to use them.
- Fork hardening on top of upstream: Lock Screen page credentials only work for recipients still on
  `ALLOWED_EMAILS`, offboarding overwrites them, and paging skips non-admitted members. Pages run
  the webhook and agent per-minute windows, count against the account window, and each group
  accepts at most 10 new pages a minute. Sharing an app (or creating one with `teamId`) from an
  agent token also needs `teams:write` and the agent budget, and each person can trigger at most
  10 team notices a minute; moving an app back out of a team notifies nobody and needs only
  `apps:write`. Request logs redact `/join/:code` and `/api/team-invites/:code`.
- Team follow-ups: an invite created with an email can only be accepted by the account with that
  email (case-insensitive). A member who leaves or is removed gets back the apps they added, as when
  a team is deleted. An app's registering token name (`createdBy`) is shown only to the member who
  added it. `/apps/enter` accepts passes from consented current members of a team-shared SHark-origin
  app, not just its adder.
- Invite preview: `GET /api/team-invites/:code` requires an allowlisted session, like the
  `/join/:code` page and the iPhone join screen that call it (both send a signed-out person to
  sign in first and reopen the invite afterwards). For a signed-in person it returns team
  metadata: the team name, the inviter's display name, the offered role, the team's member count,
  and the invite's expiry. It returns no email addresses, member list, or team ID. An unknown,
  used, or expired code returns 404. Responses are `no-store` and limited to 30 a minute per
  client IP and 600 a minute overall. Accepting also requires an allowlisted session
  (`POST /api/team-invites/:code/accept`). Cookie-authenticated team, invite, on-call, and page
  mutations refuse a foreign or `null` `Origin` with 403; the iPhone app sends no `Origin`.

## MCP server integration, 2026-10-09

Merges upstream through `97b3a97`, adopting the OAuth-protected MCP server at `/mcp` (`186e543`)
and the skill's web app and MCP guidance (`44611b5`). The TestFlight/App Store link commits
(`c732d1b`, `97b3a97`), comped team seats (`2317509`), and the iOS 1.3 version bump (`4a49c28`) are
merged as history only; their changes are not applied.

Deliberate merge resolutions:

- Upstream's `0022_oauth_mcp` collides with SHark's `0022`; the identical additive SQL is
  `0025_upstream_oauth_mcp`.
- Consent is Apple-only and served behind `requireAuth`, so a signed-out visitor goes through
  `/login`. Sessions are already restricted to allowlisted accounts, and `/mcp` re-checks the
  owner's allowlist on every call, so removing an email stops its clients immediately. The token
  endpoint re-checks it too: refresh and code exchange fail with `invalid_grant`, and tokens
  minted while offboarding commits are discarded (`lib/oauth-token-admission.ts`). A denied
  refresh revokes the presented token before provider processing; the provider retains client
  validation and its normal revoked-token family invalidation. Re-admission cannot revive that
  token. Known missing-session grant errors become `invalid_grant`; unrelated provider errors
  and opaque storage failures remain errors of their original class, including 500 responses.
- The consent page leaves high-impact scopes (`OAUTH_HIGH_IMPACT_SCOPES`) unticked, even when
  `OAUTH_DEFAULT_SCOPES` requests them. `@better-auth/oauth-provider@1.6.25` is patched
  (`patches/@better-auth__oauth-provider@1.6.25.patch`) to support a `matchConsent` option on
  `authorizeEndpoint` (covering both direct `/oauth2/authorize` and post-login resume paths), which
  `auth.ts` wires to `matchRememberedConsentScopes` (`lib/oauth.ts`). A stored consent covers a
  re-authorization request when it includes every requested non-high-impact scope (including
  `offline_access` if requested) and at least one API scope whenever API scopes are requested,
  skipping the consent prompt while restricting the issued authorization code, access token, and
  refresh token to the intersection of requested and stored scopes. Explicit `prompt=consent`
  still forces the full consent prompt (allowing step-up upgrades), and offboarding and dashboard
  disconnect still delete stored consents so re-connection prompts again.
- The Apple Watch and Mac companion scopes (`watch:*`, `macos:*`) are never OAuth scopes: they can
  answer prompts. Board scopes are grantable, and every board route has an MCP tool.
- Intentional anonymous exceptions, all of which return no account content:
  - Discovery documents: `/.well-known/oauth-protected-resource[/mcp]` and
    `/.well-known/oauth-authorization-server[/api/auth]`.
  - Dynamic client registration (`POST /api/auth/oauth2/register`), rate-limited to 5 a minute
    per client IP. Registration grants nothing without an allowlisted user's consent.
  - `POST /api/auth/oauth2/token`, `/api/auth/oauth2/revoke`, and `/api/auth/oauth2/introspect`.
    They take no session; a client authenticates with its client ID plus a PKCE-bound code, a
    refresh token, or the token being revoked or introspected. Better Auth 1.6.25 checks the
    RFC 8707 `resource` against `validAudiences` only when the client sends one and stores no
    audience on opaque access tokens, so SHark's `hark-oauth-resource-binding` plugin in
    `auth.ts` requires every `authorization_code` and `refresh_token` request to name
    `https://shark.shuv.dev/mcp` exactly and answers anything else with 400 `invalid_target`
    before the code or refresh token is spent; other bodies keep Better Auth's own answers. It
    reads the raw form in `onRequest` because RFC 8707 lets `resource` repeat and every value
    must be acceptable, while better-call's form parser keeps only the last one.
    Better Auth adds `Cache-Control: no-store` and `Pragma: no-cache` only to successful token
    responses, so `app.ts` adds them to every `/api/auth/oauth2/token` response (RFC 6749 §5.2),
    including the 413 body-limit rejection and the 500 `server_error` it answers when the handler
    or a middleware throws; a request body the plugin cannot read is 400 `invalid_request`. Every access token `/mcp` accepts was therefore
    requested for `/mcp`; tokens issued before this rule expire within their one-hour TTL. MCP
    (2025-06-18) requires clients to send `resource`; current Claude Code and OpenCode do through
    the TypeScript SDK (which sends it once it has read the protected resource metadata `/mcp`
    advertises in its 401 challenge), as do Cursor and Codex (since March 2026). Drop the plugin
    if upstream requires `resource` itself.
  - `POST /api/auth/oauth2/public-client-prelogin`, which the consent page uses to show the
    requesting client's registered name, URI, logo, and policy links. It requires a validly
    signed authorize query (`oauth_query`), which anyone can obtain by starting an authorization.
    Better Auth 1.6.25 doesn't bind the body's `client_id` to that query, so SHark's
    `hark-oauth-public-client-hardening` plugin in `auth.ts` does: the request is rejected with
    400 `invalid_request` unless the query carries exactly one `client_id` and it equals the
    body's. The same plugin removes the registered `contacts`, which can contain email
    addresses, from this response and from the session-only `GET /api/auth/oauth2/public-client`.
    Drop the binding check if upstream adds its own.

  `docs/operations.md` lists the response each one should give in its manual checks.
  `routes/mcp-oauth.integration.test.ts` runs the whole flow through the real Better Auth
  handler: registration, S256 PKCE, consent, code exchange and reuse, `resource` binding, `/mcp`,
  refresh rotation and reuse detection, and revocation.
- `/api/oauth/clients` mutations require a same-origin request, like the other session routes.
- Better Auth rate limits read the client IP the app resolves from `TRUSTED_CLIENT_IP_HEADER` or
  `TRUSTED_FORWARDED_FOR_HOPS` (production: one exe.dev hop) per `docs/operations.md`. An hourly
  sweeper deletes expired OAuth tokens and day-old anonymous clients that were never connected,
  and offboarding deletes the user's OAuth tokens, consents, and unexchanged authorization codes.
- The MCP server name is `shark`; access and refresh token prefixes stay `hark_mat_` and
  `hark_mrt_` as protocol identifiers.
- MCP tools flatten each agent route's request body into tool arguments, so `board_ask` accepts
  `callback.url` and `callback.token` (`boardCallbackSchema` in `packages/contracts/src/board.ts`).
  An MCP client with `board:write` can therefore make the server POST an ask's resolution to a URL
  it chooses, exactly as an agent token can, and webhook interaction callbacks
  (`response.callback.url`) do the same for webhook holders. This is a deliberate capability. No
  human answer is needed: an agent can create an ask with `push: "none"` and cancel it. Both
  callback types go through `lib/outbound.ts`. `publicHttpsUrlSchema` still rejects non-HTTPS
  URLs, `localhost`, `.local`, and literal private addresses at write time, but only as an early
  error. On every delivery attempt, retries included, the helper repeats that check and resolves
  every A and AAAA record. It refuses the attempt if any record is loopback, private, link-local
  (including `169.254.169.254`), CGNAT, unique-local, multicast, unspecified, `0.0.0.0/8`,
  benchmarking, documentation, or another reserved range. IPv4-mapped and IPv4-compatible IPv6
  are always refused, and NAT64 (`64:ff9b::/96`) and 6to4 are judged by their embedded IPv4
  address. It then connects to an IP it validated, trying the remaining validated records in order
  only when a connect is refused or the host or network is unreachable, with TLS SNI, certificate
  verification, and `Host` still using the original hostname, so DNS rebinding can't change the
  address between the check and the connect.
  Redirects aren't followed, requests time out after 10 seconds overall, response bodies are
  discarded, and the connection is closed once the status arrives. Any HTTPS port is allowed. A
  blocked destination fails at once without retrying. The caller sees only the delivery status and
  a coarse `callback.lastError` (`blocked_destination`, `timeout`, `network_error`,
  `internal_error` for a row that couldn't be prepared, or `HTTP <status>`), never the underlying
  error text. Network-level egress filtering on the VM would be further defense in depth.
- Browser Web Push endpoints are another server-side POST to a URL the user supplies, so
  `webPushSubscriptionSchema` only accepts HTTPS endpoints on the default port at the push
  services production browsers use (`WEB_PUSH_SERVICE_HOSTS` in
  `packages/contracts/src/url.ts`): `fcm.googleapis.com`, `jmt17.google.com` (the GCM front
  end some Chromium builds register through), `updates.push.services.mozilla.com`,
  `*.notify.windows.com`, and `*.push.apple.com`. Delivery repeats that check on every stored
  row; a row that fails it is never sent and is deactivated like an expired subscription. An
  allowlisted host is then resolved through `lib/outbound.ts` and refused, without deactivating
  the row, if any record isn't public, and `web-push` gets an `https.Agent` whose `lookup`
  returns only the validated records, so TLS and `Host` keep the hostname while the socket
  can't be rebound. Each subscription gets one 10-second deadline (`WEB_PUSH_TIMEOUT_MS` in
  `lib/web-push.ts`) covering both the DNS resolution and the push request, since `web-push`'s
  own `timeout` only starts once its socket exists. Subscriptions on the same push host share one
  resolution per fan-out. A blocked address, a resolver failure, or the deadline expiring is
  reported as a delivery error and never deactivates the row. Removing or testing an existing subscription still accepts any HTTPS
  endpoint, so a row stored before the allowlist can be deleted.
- Dependency footprint: `@modelcontextprotocol/sdk` is a production dependency of
  `@hark/website`. Per `pnpm-lock.yaml` it brings about 90 transitive packages, 54 of which
  nothing else in the website's production tree uses. They include `express@5`, `body-parser`,
  `qs`, `router`, `send`, `serve-static`, `cors`, `express-rate-limit`, `eventsource`,
  `cross-spawn`, `ajv`, and `ajv-formats`. SHark serves MCP through Hono with the SDK's
  web-standard transport, so none of the Express stack runs. The esbuild server bundle includes
  only the SDK's server and JSON-schema code (`ajv`, `ajv-formats`, `fast-uri`,
  `json-schema-traverse`, `zod-to-json-schema`, `content-type`). The runtime image installs only
  `@hark/website-runtime` (`better-sqlite3`, `expo-server-sdk`). Dependency and security reviews
  should still count the full set, because an advisory against it is reported against the
  lockfile and a future import could bundle it. Recheck with
  `pnpm --filter @hark/website why express` and an esbuild metafile.

## CLI and compatibility names

`sharkctl` is the canonical fork CLI and package. Keep `HARK_*`, `@hark/*`, the `hark` config
directory, SQLite names, token prefixes and hash-domain strings, notification category IDs,
`HarkAgentActivity`, webhook routes, DTOs, migrations, and `Hark-Callbacks/1` stable unless a
separate migration explicitly changes them. Also pin the HTTP 400 `Invalid device selection`
error literal: the broker permits device-selection replacement only for that exact pre-insertion
rejection. Its fixture must be updated deliberately if upstream wording changes.
These are protocol or persistence identities, not
visible incomplete branding.

## Security-first sync, 2026-10-31

Selective port of Hark's October 22 hardening batch and the October 28 Expo authorization-proxy
follow-ons. This is not a merge of `upstream/main`. Feature drift (landing, billing, Live Activity
layouts, the `hark.fyi` move, AWS CDK) stays on Hark.

Landed, adapted to SHark:

- `9e0523e`, `0a3410d`, `aa6a046` — `/api/auth/expo-authorization-proxy` accepts a single
  `authorizationURL` whose origin is `https://appleid.apple.com` and, when the browser sends them,
  only `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document`. Cross-site and same-site fetches
  are refused. Google is not an allowed target: SHark has no Google sign-in. There is no legacy
  host redirect; SHark has one public origin.
- `9e0523e` — `secureHeaders` (frame denial, CSP with `form-action 'self'`, nosniff, referrer,
  permissions policy, and `Strict-Transport-Security: max-age=15552000; includeSubDomains`).
  The process still listens on plain HTTP; browsers honor that HSTS header when the TLS edge
  forwards it. Pattern-based access-log redaction (existing `/conversation/v1/` redaction
  kept), `requireAuth` rejects unsafe methods with a foreign `Origin` or `Sec-Fetch-Site: cross-site`,
  dynamic OAuth client metadata is bounded to https links, and `/.well-known` CORS lists
  `allowHeaders` explicitly. Better Auth rate limits read only `x-shark-client-ip`, which the app
  sets from `TRUSTED_CLIENT_IP_HEADER` or `TRUSTED_FORWARDED_FOR_HOPS` and otherwise strips.
  Production refuses to start when neither is set.
- `5b67ee8`, `eda403f` — `/api/*`, `/hooks/*`, and `/mcp` send `Cache-Control: no-store` unless the
  handler already set one. HTML shells revalidate; Vite's hashed `/assets/*` are
  `private, immutable` because those files stay behind `requireAuth`.
- `5b67ee8` — a signed OAuth consent `sig` can succeed only once (`lib/oauth-consent-replay.ts`).
  The guard reads JSON with Better Auth's case-insensitive `application/json` and `+json`
  matcher, so `Application/JSON` cannot skip the reservation.
- `2abb0d0`, `b93794b` — a device row moves to another account only when the request's APNs token
  matches the stored one, or the row has no APNs token and Expo has already cleared `active`.
  The 30-day idle takeover is not adopted. The active-device recount inside the registration
  transaction includes web and macOS endpoints, matching SHark's existing cap.
- `9e0523e` — OAuth grant rows (`api_token.oauth_client_id`) do not count toward the CLI token cap.
- `7a79b9e` — MCP read results that quote other senders, including board answers, start with an
  untrusted-content notice. `sharkctl` refuses `HARK_API_URL` when it disagrees with the stored
  token's origin (exit 3), requires https except on loopback, opens the login page only when it is
  that same origin, and revokes a minted token that was not saved. Permission setup warns when
  `sharkctl` is running from an npx cache.
- `7a79b9e` — `hono` ^4.13.11, `@hono/node-server` ^2.1.3 (`GHSA-rmxm-3fg6-px4f` still
  affects 1.19.17; 2.1.3 is the fixed 2.x floor and keeps the `hono` ^4 peer), and overrides for
  `undici` ^7.29.1 and `fast-uri` ^3.1.9 (`GHSA-w74x-v6f9-j3xg`, `GHSA-wjr9-j795-jxcr`).
  `minimumReleaseAge` is 7 days. The runtime image is digest-pinned,
  root-owned, and read-only except `/data`; `compose.yaml` drops all capabilities, sets
  `no-new-privileges`, and keeps the publish address on loopback. The image is still the GHCR
  digest named by `SHARK_IMAGE`, not a local build of Hark's compose file.

Already present in SHark, so not re-ported: webhook and on-call admission inside one SQLite
transaction, callback DNS pinning in `lib/outbound.ts`, Apple-only allowlist auth, and https-only
consent logos (`publicHttpsHref`).

Deferred on purpose:

- `4c75b31` iOS link confirmation, avatar fetch bounds, and website-data clearing. Those edits sit
  on rebranded Expo routes and the SSHuv handoff, which stays HTTP(S)-only and prefix-scoped.
- `7a79b9e` `sharkctl --stdin` key allowlist. Hark's allowlist does not cover SHark board,
  permission-bridge, or broker commands; a blind port would drop legitimate fields.
- `5b67ee8` self-hosted Inter/Geist fonts and the CLI authorize confirmation screen. SHark does not
  load Google Fonts, and the authorize page is the fork's own shell.
- `bb2e160` invite quotas, display-name sanitizing, and owner-deletion succession.
- `3392b72` Autumn fail-open. SHark has no billing runtime. Device-cap recount is the part that
  applied, and it landed with the device claim above.
- `4373cb2`, `dac00d8`, `f98b172` AWS CDK, IMDS, Litestream, and the immutable OIDC deploy subject.
  Production stays the Docker/GHCR/`shark-prod` path. GitHub Action SHA pins on
  `production-update.yml` were not copied.
- `3ec02d3` and every later landing, pricing, dashboard, and Live Activity commit.

## Upstream fix ports

- `0bc301d` — Live Activity delivery recording re-reads status inside SHark's existing immediate
  write transaction. A late start or update result preserves a terminal status and `endedAt`
  while still recording the attempt and APNs outcome. The webhook insert-conflict fallback returns
  SHark's existing 409 for a different payload, matching the transaction's idempotency recheck.
  [#174](https://github.com/shuv1337/shark/issues/174) extends this port with SHark-specific
  rules: a late start or update now records only its attempt (and APNs outcome on a live
  delivery), a late start failure leaves a natively registered delivery alone, an explicit end
  keeps its outcome on a cleanup-released delivery, a replacement end marker carries no earlier
  outcome, post-dispatch activity writes re-read the activity instead of reviving or overwriting
  it, a rejected token is cleared only while it is still the stored credential, and a late end
  replay only resends an end attempted on that delivery.
  [#175](https://github.com/shuv1337/shark/issues/175) adds device-scoped native ID checks,
  rejects expired registrations and removes the foreground fallback that guessed an unbound
  delivery. Only a signed registration can correct a stale pin on its own delivery. A session
  upload must name the server activity or match a unique pin. Explicit ends capture their live
  deliveries at admission and count the latest owned attempt per delivery. Migration
  `0033_live_activity_recovery` keeps attempt history across device removal and stores replay
  claims. Startup reconciles interrupted starts and resumes pending ends. Expo token observers
  discard work from a stopped subscription, a prior scan or an earlier account generation.
  On authenticated foreground transitions with a device ID, Expo also signals the patched
  Swift registrar to retry unacknowledged tokens on surviving activities. The optional
  `ExpoWidgets` method takes no arguments and returns no signed registration material.
- `7f48a0b` — ops alerts and agent feedback, selectively ported (S3):
  - `lib/ops.ts` posts to the optional `OPS_WEBHOOK_URL` (https only; unset, empty, or under
    tests it sends nothing). Unlike upstream's bare `fetch`, it goes through the pinned
    `lib/outbound.ts` helper like every other server-side POST, with a 5-second limit, and logs
    only a coarse failure reason. It never throws. `OPS_WEBHOOK_URL` must pass `publicHttpsHref`.
    `app.onError` and the OAuth token endpoint (a thrown handler or a Better Auth 5xx, reported
    once; 4xx stays quiet) and the on-call worker report errors: SHark's equivalents of upstream's
    repeat-alert, escalation, and worker-tick paths are the undelivered-page retry, each
    escalation, and a failed worker tick, which previously escaped as an unhandled rejection.
    Overlapping ticks join the one in flight, so a slow failing tick reports once. Text is clipped
    by whole code points within both the webhook schema's UTF-16 limits and the UTF-8 byte limit. The
    first error alerts at once, then one per 10 minutes with the count held back. Alerts carry the
    access-log-redacted path (`redactedRequestPath`, `/conversation/v1/` redaction kept) or job
    name and only the fixed `errorClass` label, never the error message, because messages can
    carry query parameters or credentials. Alerts are filed under the `SHark ops` project.
  - `POST /api/agent/feedback` (`kind` `bug|feature|question|other`, `message`, optional
    `context`), any agent token, 5 an hour and 20 a day per account in one immediate transaction
    (429 `rate_limited`). Rows go to a new `feedback` table in additive migration
    `0031_agent_feedback` (upstream's `0027` collides with SHark's numbering), generated with
    `drizzle-kit generate`; the readiness and backup contracts expect it. Text that looks like a
    credential (`findBoardSecret`, the board's screen) is refused with 422; `sharkctl feedback`
    screens with the same check before sending. No feedback-specific link screening is added. Reports and the forward name the account ID and a neutral sender (`agent token tok_…`
    or `OAuth client tok_…`), never the email or the token/client display name. Reports go to "the SHark operator", not the
    Hark team; the `support@hark.fyi` and Hark-issue pointers are not imported.
  - MCP `feedback_submit` (user's go-ahead, no secrets), one MCP server-instruction line, the
    OpenAPI operation, docs, `sharkctl feedback <message> [--kind] [--context]`, the sharkctl
    README, and the skill. No version bump: upstream's harkctl 0.8.2 and skill 1.10.0 bumps are
    not adopted because SHark keeps one product version.
  - Not ported: landing, Halloween, dashboard, and AWS changes from the same window.

## Liquid Glass and iPad port (S2), 2026-12

End-state selective port of upstream `aa6a046..b348b880` (PR #16 Liquid Glass + Nov 1 iPad), plus
the Delete Account ordering and Apps-scroll fixes from `0450441`, landed across five slices (A:
shell, B1: primitives + Inbox root, B2: rest of Inbox stack, C: Apps/web/account, D: Teams + iPad
finish) with zero server, contract, or API changes.

Ported and adapted to SHark:

- **Shell & targets:** iOS 26.0 deployment target (`ios.deploymentTarget` and
  `expo-build-properties`), `expo-haptics` ~57.0.3, direct `expo-glass-effect` 57.0.1, native
  `NativeTabs` (`Inbox` / `Apps` / `Teams`, launch screen `Inbox`, `sidebarAdaptable` on iPad),
  `PagesAccessory`, `SharkKeyCommands`, route moves with `+native-intent` (`/projects` → `/inbox`,
  `shark://` and legacy `hark://` links), and unconditional `supportsTablet: true` with all four
  iPad orientations in PR D. Extensions stay on iOS 16.4 (`dev.shuv.shark.notification-service`)
  and watchOS 9.4 (`dev.shuv.shark.watchkitapp`), and SHark keeps its newer SDK 57 patch line and
  operator-owned `expo-widgets` patch.
- **Design tokens & primitives (`src/ui/`):** Adaptive light/dark SHark navy and warm red via
  `DynamicColorIOS` (with Increase Contrast light/dark overrides) instead of upstream's light-only
  teal; system font throughout the app for Dynamic Type and Inter only on Sign In and Set Up;
  `List`, `Section`, `Cell`, `Row`, `LabeledRow`, `SwitchRow`, `ActionRow`, `Button`, `Avatar`,
  `EmptyState`/`ErrorState`/`LoadingState`, `StatusDot`, `TabRootToolbar`, layout metrics in
  `src/ui/tokens.ts` (`readingWidth = 680`, `measureWidth = 600`), and `src/lib/layout.ts`
  (`REGULAR_MIN_WIDTH = 700`, `useLayout`, `useHover`). Legacy `src/components/screen-parts.tsx`
  and `src/lib/theme.ts` are deleted.
- **Inbox, Apps, Web, Settings, Teams, On Call, Page, Join:** Ported end-state Liquid Glass
  screens and components (`src/components/inbox/*`, `src/components/apps/*`,
  `src/components/web/*`, `src/components/teams/*`), keeping SHark's durable inbox as "All
  Activity" (`(tabs)/(inbox)/activity.tsx`), `inbox-detail` and `notification-detail` as cold/warm
  notification-tap landings, `/apps/enter` + `X-Shark-Entry: 1` + `credentials: "omit"` on web
  views, iPad native web bar, Apple-only Sign In, Set Up (`app/home.tsx`), Settings sheet (App
  Icon, Recent Deliveries, Delete Account ordering from `0450441`), link confirmation (`Open
  Link?` on external links with SSHuv exempt on notification taps and dedicated `openWebExitLink`
  on web views), session-gated invite preview (`teamInvitePreviewCode`), `PENDING_JOIN_CODE_KEY`
  replay, `dismissNotificationsForPage`, and SHark's server-aligned 409 escalation conflict
  handling.
- **Preserved fork invariants:** Root `_layout` withdrawal `setNotificationHandler`, single
  `createNotificationResponseHandler` with readiness gate (including Apple-exchange and local
  cleanup holds), inbox-first routing, SSHuv order (`join → on-call → SSHuv fail-closed → detail`),
  `startLiveActivityTokenSync`, epoch-keyed root `<Stack>`, per-user generation-scoped caches and
  single badge path through `app-directory.ts`, `QueueFullError` handling, and stale/cross-account
  result dropping across every async load and mutation. `scripts/check-fork-boundaries.mjs` enforces
  forbidden upstream domains, team IDs, EAS project IDs, and `harkctl` under `apps/expo`.

Deliberately left out of S2:

- Asks / attachments / deck screens and supporting dependencies (`inter-tight`, `marked`,
  `expo-video`, `expo-file-system`).
- Critical Alerts, alarm/time-sensitive paging settings (`OncallSettingsDto`, `app/critical-alerts.tsx`),
  and page `urgency`, `timeline`, and `ringing` fields (no server or contract changes).
- Seat-limit / billing UI (`SeatLimitNotice`, `isSeatLimitError`, `TEAM_BILLING_URL`) and upstream
  analytics (`src/lib/analytics.ts`).
- Onboarding rework, Keychain storage migration (`0d85969`), and universal invite links (`698dff9`).
- `ea5835fd` (Xcode-archive release path; signing is held, EAS owns build numbers, and the product
  version stays `1.0.0`).
- `hark-website-data` (web-data clearing remains stubbed in `src/lib/website-data.ts`) and
  `hark-menu-gate` (`expo-modules-core` 57.0.16 ships `SystemMenuTouchGate`).

Server follow-ups from S2:

- [#184](https://github.com/shuv1337/shark/issues/184) — Keep Better Auth's 24-hour freshness
  gate on session listing and account unlinking. Instead of upstream `07c28ed`'s global override,
  the native app can finish deletion with a fresh, session-bound Apple challenge. The original
  native authorization-code exchange supplies revocable grants only.
- [#185](https://github.com/shuv1337/shark/issues/185) — Each registration rotates the unregister
  proof. Sign-out also attempts owner-scoped removal with its original session in case the
  registration response was lost. Deferred retries use only the exact registration proof,
  even if another account has since claimed the same push token.

## Upstream review

Before importing upstream changes, fetch upstream, inspect commits and the full diff, resolve the
small brand/config layer deliberately, then rerun the automated baseline and physical-device smoke
tests. Never merge an upstream change directly into production.
