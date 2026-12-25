# SHark v1 operations

External Apple, Expo, DNS, vault, backup, and deployment-transport setup is tracked in
[`provisioning-gates.md`](./provisioning-gates.md). Treat every unresolved item there as a release
gate.

## Architecture

`shark.shuv.dev` is a private single-operator web/API origin. exe.dev terminates HTTPS and proxies
to loopback-bound port 8787 on `shark-prod`. SQLite persists in the named `shark-data` volume.
Ordinary iPhone notifications use Expo Push Service, browser notifications use standards-based Web
Push with VAPID credentials, and the native macOS companion plus Live Activity start, update, and
end pushes use direct APNs credentials. macOS uses topic `APNS_MACOS_BUNDLE_ID` (default
`dev.shuv.shark.macos`) and the same team APNs signing key. The root-scoped service worker is a
static production asset and must remain available at `/sw.js`; do not cache authenticated API
responses in it.

The production environment must set `NODE_ENV=production`, `DEPLOYMENT_MODE=self_hosted`, the exact
Apple allowlist, a unique Better Auth secret, complete Apple and APNs credential groups, an Expo
server access token, a complete VAPID key/subject group, production APNs mode, and the frozen SHark
bundle identifiers. Startup fails closed when the matrix is incomplete.

Client IPs key the per-client rate limits (Better Auth, including anonymous OAuth client
registration at `/api/auth/oauth2/register`, device authorization, and invite previews). Cloudflare
is DNS-only, so `CF-Connecting-IP` is client-controlled and must not be trusted. In production,
`X-Forwarded-For` reaches the app with two entries, both the real client IP, after any value the
client sent. Only the rightmost entry is the client address seen by exe.dev; earlier entries can be
forged. Production therefore sets `TRUSTED_FORWARDED_FOR_HOPS=1` and leaves
`TRUSTED_CLIENT_IP_HEADER` unset, so the app trusts only the rightmost entry. The reviewed
`compose.yaml` defaults the value to `1` and `shark-materialize-secrets` writes it. Both are
operator-installed copies: until `/etc/shark/compose.yaml` and
`/usr/local/sbin/shark-materialize-secrets` are reinstalled from the reviewed revision, the running
service keeps the previous behavior (Better Auth trusts only a single-entry `X-Forwarded-For`, so
callers that forge one share a bucket, and the app's own per-client limits stay global). Never set
the value above the real number of appending proxies, or a forged entry becomes trusted.

The server also sweeps OAuth storage hourly: expired access and refresh tokens, and anonymous
registered clients older than a day that never gained a consent, token, or grant.

## Per-minute rate limits

`SERVICE_RATE_LIMIT_PER_MINUTE` bounds each webhook service and each agent token (the requester
window), and `ACCOUNT_RATE_LIMIT_PER_MINUTE` bounds an account's total, both over the last 60
seconds of recorded work. `apps/website/src/server/lib/rate-windows.ts` holds the one definition
every surface uses:

- Service window: the webhook service's events, Live Activity operations, and pages.
- Requester window: the agent token's Live Activity operations, interactions, one-shot
  notifications (including board ask pushes and each board push retry), and pages.
- Account window: every event from the owner's services, every interaction not tied to an event
  (a webhook notification with `response` counts once, as its event), every agent notification,
  board push retry, and page, and every Live Activity operation not tied to an interaction (the
  interaction already counts).

Each path checks the windows early to answer cheaply. Every counted surface then checks again in
the same synchronous better-sqlite3 transaction that inserts the counted row, so concurrent
requests cannot overshoot them: webhook notifications (with the `response` interaction in the same
transaction) and pages, agent notifications, interactions, agent pages
(`/api/agent/oncall/:id/pages` and `/api/agent/notifications` with `oncall`), board ask pushes,
and Live Activity starts, updates, and ends from agent tokens and activity webhooks. A Live
Activity start runs admission, then ends any blocking activity, then inserts its activity and
operation rows, all in one transaction, and sends pushes only after it commits, so a refused start
ends no live activity and sends nothing (it may still mark rows that were already past expiry as
ended). If a blocker changed after the start planned its replacement, the transaction ends it from
its current row, or rolls back with `409 ACTIVE_ACTIVITY_CONFLICT`; updates and ends still
compare-and-swap the activity sequence. `rate-windows.guard.test.ts` fails if a new insert into a
counted table appears outside the known admitted call sites. A request with an `Idempotency-Key`
skips the early check and, inside the
transaction, replays a stored twin before admission, so a raced duplicate replays instead of
answering `429`. A project named by a webhook or agent notification is created in that transaction
only after admission, so a refused notification leaves no project behind.

A board push retry of a failed attempt is admitted in the same way and records its own
`agent_notification_retry` row, so every attempt counts in the window it was made in and earlier
attempts keep their usage. Retry rows only matter for 60 seconds, so the board sweeper deletes
those older than an hour, in batches of 1000 each minute. The transaction also claims the attempt with a fresh claim id, and only
that claim may record the outcome. A revision with an attempt still sending in this process is
never reclaimed; one stuck in `processing` for two minutes and not running here (for example after
a restart) is treated as abandoned and may be retried. Each on-call group also accepts at most 10
new pages a minute, enforced the same way. These guarantees assume the deployed shape: one app
process on one SQLite connection.

Accepted residuals:

- Agent app sharing and team app creation check the agent budget but record nothing it counts.
- Team notices (invites, shared apps, on-call override notices) record an agent notification for
  each recipient outside the windows; they have their own per-sender cap instead.

## Admission and identity

Sign in with Apple is the only provider. Add exactly the verified real or Apple relay email returned
for the operator; comparisons are trimmed and case-insensitive, but aliases and relay mappings are
never inferred. The Apple provider subject remains the stable account identity.

Removing an email from `ALLOWED_EMAILS` blocks new and existing browser sessions, API tokens,
webhooks, interaction credentials, device authorization, Live Activity credentials, and MCP OAuth
access tokens on their next request; the OAuth token endpoint refuses refresh and code exchange with
`invalid_grant`. Then run the bundled offboarding command in the production image:

```sh
DEPLOY_GIT_SHA='<deployed-full-sha>' \
SHARK_IMAGE='ghcr.io/shuv1337/shark@sha256:<deployed-digest>' \
docker compose --env-file /home/exedev/shark/.env --file /etc/shark/compose.yaml \
  run --rm --no-deps \
  -e OFFBOARD_EMAIL='exact-apple-email@example.com' \
  shark node dist/operator/offboard-user.js
```

The command revokes Apple grants and persisted access (sessions, API tokens, webhooks, devices,
interaction and on-call page credentials, and MCP OAuth access tokens, refresh tokens, consents,
and unexchanged authorization codes) but preserves account data. Re-admitting the address later requires new sign-ins and new
MCP consent. Use the separate
authenticated account-deletion flow only for permanent deletion.

### iPhone sign-out and account deletion

`POST /api/devices` returns an `unregisterSecret` once alongside the device. A successful
registration, refresh or ownership transfer replaces the SHA-256 digest stored on the device.
Existing rows get a digest when the phone next registers. Treat the proof as a credential. Keep
it in SecureStore, out of logs, URLs, device listings and verification records.

`POST /api/devices/unregister` accepts a JSON body with `deviceId` and `unregisterSecret`
without a session. It returns the same success for a current, stale, wrong or already consumed
well-formed proof. Only the exact current proof can delete a row. The body limit is 1 KiB.
Each trusted client can make 30 requests per minute, with a global cap of 600 per minute.

The iPhone records the Expo token in SecureStore before posting registration and clears that
marker after saving the response. If the response was lost, the previous proof may be stale.
At sign-out the app tries a valid proof first. While the original session is available it also
calls `DELETE /api/devices` once per distinct confirmed or unconfirmed Expo token, even after a
successful proof response. The server scopes each DELETE to the signing-out user. Both steps
share a five-second budget, with at least half reserved for the authenticated request when
both are possible. Malformed proofs are discarded with a fixed warning. Keychain read failures
still leave local state intact so the user can retry.

Only proof requests can retry on launch. SecureStore keeps up to four distinct pending
registrations, dropping the oldest when full. Each gets at most three launch attempts, without
a cookie. Success and 4xx responses other than 408 or 429 end retries. Offline cleanup remains
best effort. In particular, if a rotation response was lost and the authenticated DELETE also
fails, the previous proof cannot remove the rotated row. Pushes can continue until removal or
transfer. Never replay the authenticated DELETE after sign-out.

Deploy the server before distributing the updated iPhone app. A valid session aged 24 hours
or more still receives `SESSION_EXPIRED` from Better Auth's ordinary deletion request. The
updated app then requests a five-minute, single-use nonce at `POST /api/apple-auth/delete-challenge`.
It prompts for Apple sign-in and submits the nonce and identity token to
`POST /api/apple-auth/delete-account` under the same session. The server verifies the native
audience, Apple signature, issuer, token age, expiry, nonce and linked subject before invoking
Better Auth's deletion callback. Revoking the stored Apple grants remains mandatory. A session
expiry or verification refusal prompts the user to sign in again. Transport failures and 5xx
responses prompt a retry and leave local state intact. Never test deletion on a real operator
account.

## Backup and restore

Before every non-first deployment, the operator promotion helper stops the app, checkpoints the WAL,
copies the main SQLite file, opens the copy read-only, requires `integrity_check = ok`, verifies the
entire sequence of timestamps and Drizzle SQL hashes in insertion order, then checks the schema.
All tables introduced through that checkpoint must be present, and tables from later known
migrations must be absent. The same rule applies to `device.unregister_secret_hash` from
0032 and `live_activity_delivery.end_replay_claim` from 0033. The helper requires a verified
encrypted Restic snapshot before starting the new image.

The nightly helper runs the same validator from the current image. The deploy helper runs it
from the incoming image, so an intact older prefix is valid before upgrade. Readiness requires
the full current history, table set and both columns. On failure, check the logged stage
(`open`, `copy` or `verify`) and SQLite code when present. Preserve the original database and
investigate any mismatch before retrying. Keep previously applied migration SQL files byte-for-byte intact.

The rsync.net repository suffix is `repos/shark-prod`. Nightly snapshots run at 02:00
`America/Los_Angeles`; retention is 7 daily, 4 weekly, and 6 monthly. The Restic password exists
only in the isolated 1Password backup vault, so 1Password recovery is an explicit disaster-recovery
dependency.

Quarterly, restore a selected snapshot into a disposable Compose project. Verify migration state,
integrity, account, services, devices, events, interactions, and Live Activity records. Start the
restored service with isolated credentials, verify readiness, then destroy the disposable project.
Expired push tokens are expected; reopening each iPhone re-registers it.

## Deployment and rollback

Land through a pull request with an up-to-date green `Verify source` check and resolved
conversations. Squash or rebase to keep `main` linear. During handoff, prepare the
[nonsecret ledger entry](./verification.md#deployment-handoff) and mark outstanding checks pending.

The manual GitHub workflow on `main` verifies the monorepo, publishes
`ghcr.io/shuv1337/shark:<full-sha>`, and attests the exact image digest. It has no VM credential and
does not deploy. The operator invokes the production helper through their existing exe.dev
identity with the reviewed SHA and digest, detached from the SSH session with `setsid nohup` (see
`deploy/README.md`). Abort a detached run with `SIGTERM` to its process group; it ignores `SIGHUP`.
If the helper fails, or receives `SIGINT` or `SIGTERM`, after it starts to stop the current
container and before it records the new release, it waits for the stop and restarts the previous
release. A `SIGHUP` to an attached run after the new container has started leaves that release
running but unrecorded, because its migrations may already have run; during the new `compose up`
it does so only if the service container is already running the new image. The host anonymously pulls the public image, verifies
its repository, signer workflow, `main` ref, source SHA, hosted runner, and digest, then fetches
application and backup secrets through separate 1Password service accounts with disjoint vault
access. It records the image
ID and digest, pre-deploy snapshot ID, source SHA, and timestamp.

For rollback, stop the current container, select the previous recorded full SHA and image ID,
restore the matching pre-deploy database only when migrations are incompatible, start the previous
release, prove the running image ID, then verify readiness, authenticated dashboard access, and one
test notification. Rollback stays a manual operator step; the schema-compatible case was drilled
on 2026-10-10 (`docs/verification.md`), and a rollback that needs the database restore has not
been.

### Live Activity token registration and rollback

Migration `0033_live_activity_recovery` adds a nullable replay claim to each delivery.
It rebuilds `live_activity_delivery_attempt` with its original row IDs and inbox trigger.
Removing a device still removes its deliveries and credentials. Attempts now keep the
delivery ID until the owning activity or operation is deleted, so a sibling's late end
does not lose the removed device's outcome. Previously deleted attempts cannot be restored.

Migration `0034_live_activity_start_registration` retains the activity and delivery IDs
when device removal would erase the last evidence of registration for a start without a
receipt. Recovery can then count the registration even if its original count update failed.
A stored start result takes precedence. The IDs disappear with the activity. For registrations
lost before upgrade, the migration preserves only the number of settled accepts that surviving
targets cannot explain, capped by the number of missing targets. A surviving registration
whose repair failed before upgrade can already explain an accepted count from a removed
device. In that case the old total can remain low because the original credit cannot be
attributed to either device. The migration preserves the recorded count and recovery uses
registration evidence retained after upgrade. Readiness checks for the retention trigger on
`live_activity_delivery` and the `legacy_start_accepts` column on `live_activity_operation`.

At startup the server clears the native ID, encrypted update token, token timestamp and claim
on **every** delivery sharing a native ID with another delivery on the same device. The boot log
contains only the affected row count. This repair is safe to repeat. A signed registration can
correct a unique stale pin on its own delivery. A session upload cannot change a pin. Neither
route can claim a pin held by a different delivery on the device.

Start a single server process against the database. Before serving requests it reconciles
interrupted starts from stored results and fails still-pending targets without sending another
start. It requeues eligible interrupted end replays and sends them in the background. A
registration retry or matching idempotent end can also pick up a pending replay. A crash after
APNs accepts an end and before SQLite records the result can repeat that end with the same
timestamp and operation. Only the current claim can update the outcome.

After duplicate repair, a server-started activity needs a fresh signed registration from its
own iOS registrar. Foreground session uploads with only a native ID can rotate an existing
binding. They receive 404 for an unknown or ambiguous ID.

On iOS 17.2 and later, the native registrar makes up to five signed attempts for each
observed token and scans surviving activities on cold launch. In builds with the foreground
retry, returning to the foreground while signed in with a registered device also triggers
one signed attempt per surviving activity with an unacknowledged current token. Concurrent
scans share in-flight work. A rotated token supersedes queued retries. Acknowledgments live
only in memory, so a cold launch can re-register a token acknowledged before a database
repair. The server still enforces delivery ownership and expiry.

Older builds need a cold launch after retry exhaustion. Keep physical-device acceptance
pending until a build with the native patch recovers a missed registration on foreground
without relaunching. To check the registrar locally after a frozen install, run
`bash apps/expo/tests/live-activity-registrar.sh` on macOS with Swift installed. The harness
uses synthetic activities, HTTP responses and a mock clock.

**Rollback across 0034 requires the pre-0034 database.** Readiness requires 35 ordered
records ending at `1798194273693`. To return to 0033, follow the
[verified restore procedure](#rolling-back-across-a-pending-migration) using the copy with
34 records captured before 0034. Preserve a separate copy of the migrated database for
reconciliation. A restore cannot recall pushes already sent.

## Manual checks

SHark has no proactive monitoring beyond the optional ops webhook below. Check these manually
after deployment and during operator review:

- `https://shark.shuv.dev/api/health` returns 200 and only `{"ok":true}`.
- Anonymous `/`, `/docs`, `/privacy`, `/terms`, `/board`, `/inbox`, `/teams`, `/settings`,
  `/dashboard`, and `/cli/authorize` are denied, as are the addresses that carry an id:
  `/inbox/<id>`, `/teams/<id>`, `/board/ask/<id>`, and `/dashboard/teams/<id>`.
- Any other page address — anything without a file extension, such as `/pricing` or a typo — is
  also denied anonymously, and returns the application's 404 shell to a signed-in reader, so the
  client renders its own not-found page. This is the only shell served for addresses that have no
  page. It must not change what the rest of the boundary answers:
  - Spot-check that `/api/nope`, `/mcp/anything`, `/.well-known/anything`, and `/foo/bar.json`
    return 404 with or without a session.
  - `/assets/*` checks the session before it looks for the file, so a miss returns 401 anonymously
    and 404 signed in, never the shell. Spot-check `/assets/missing.js` both ways. An anonymous
    request that accepts `text/html`, such as typing the address into a browser, returns 302
    with `Location: /login?next=%2Fassets%2Fmissing.js` for this probe.
- The OAuth endpoints for the MCP server are intentionally anonymous. They must not return account
  data:
  - `GET /.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`,
    `/.well-known/oauth-authorization-server`, and
    `/.well-known/oauth-authorization-server/api/auth` return 200 discovery metadata only.
  - `POST /api/auth/oauth2/register` accepts dynamic client registration. It is rate-limited per
    client IP and grants nothing without consent. An empty body returns 400.
  - `POST /api/auth/oauth2/token`, `/api/auth/oauth2/revoke`, and `/api/auth/oauth2/introspect`
    authenticate with a client ID, code, or token instead of a session. An empty form body returns
    400, and JSON returns 415. An `authorization_code` or `refresh_token` request whose
    `resource` is missing or is not exactly `https://shark.shuv.dev/mcp` returns 400
    `invalid_target` without spending the code or refresh token. Every `/api/auth/oauth2/token`
    response, errors included, carries `Cache-Control: no-store` and `Pragma: no-cache`.
  - `POST /api/auth/oauth2/public-client-prelogin` accepts JSON and verifies a signed
    `oauth_query` instead of a session. An empty JSON body returns 400, a `client_id` that
    differs from the signed query's returns 400, and valid JSON with a validly signed query for
    the same client returns 200 with the client's public registration fields, without
    `contacts`.
  - `/mcp` without a valid bearer token returns 401 with a `WWW-Authenticate` challenge that points
    to the protected-resource metadata.
- The team invite preview `GET /api/team-invites/:code` returns 401 without a session. Signed in,
  a valid code returns only the team name, inviter name, role, member count, and expiry, with
  `Cache-Control: no-store`. An unknown code returns 404, and more than 30 requests a minute from
  one client returns 429. The access log records it as `/api/team-invites/:code`. See
  `docs/upstream-delta.md` for why each anonymous exception is acceptable.
- The running container image ID matches the release provenance.
- The latest nightly/pre-deploy Restic snapshot is verified.
- Disk pressure, container restarts, and the capped local log files are healthy.
- Expo receipts and APNs responses are reviewed; expired native tokens are deactivated per target.
- The anonymous app assets return their expected content types: `/sw.js`, `/favicon.png`,
  `/app-store-icon.png`, `/manifest.webmanifest`, `/apple-touch-icon.png`, and the three explicit
  files under `/icons/`. Any other `/icons/*` path and all `/assets/*` remain private.
- Sign-in with no requested destination lands on `/board`, matching the manifest's `start_url`. A
  notification that carries no URL of its own opens `/inbox`. `/dashboard` and
  `/dashboard/teams/<id>` still redirect, so older push payloads and the iPhone app's registered
  web app keep working.
- A signed-in browser can enable, test, disable, and re-enable notifications without creating
  duplicate active subscriptions.
- Web Push responses with an expired subscription status deactivate only that browser target; they
  do not prevent delivery to healthy iPhone or browser targets. A push service that resolves to a
  non-public address, fails DNS, or doesn't finish resolution plus the request within 10 seconds
  is reported as a delivery error for that target and leaves the subscription active.
- A signed macOS app can complete device-code authorization, register its APNs token, refresh the
  server-backed inbox, and submit each approval/reply at most once. Private-preview mode must redact
  APNs alert content and omit notification actions.

Never retain emails, tokens, webhook URLs, push identifiers, OAuth codes, callback credentials,
private keys, or notification/reply content in Git, CI output, logs, screenshots, or verification
records.

### Optional ops alerts and agent feedback

`OPS_WEBHOOK_URL` is optional and unset by default; production does not set it. When set, it must be
a public `https` URL, normally a SHark webhook service on the operator's own account, and it is a
secret like any webhook URL. The server posts to it through the pinned outbound helper
(`lib/outbound.ts`: public addresses only, no redirects, 5-second limit) and never lets a failed
alert break the request or worker that raised it. It receives:

- Server errors from `app.onError`, the OAuth token endpoint (a thrown handler or a Better Auth
  5xx; ordinary 4xx is not reported), and the on-call
  worker (escalations, undelivered-page retries, and a failed worker tick). The first error alerts
  at once, then at most one alert per 10 minutes, carrying the count of errors held back. An alert
  holds only the access-log-redacted method and path (or the job name) and a fixed error class;
  the corresponding server logs record the operation and fixed class without exception messages,
  stacks or raw error objects.
- Agent feedback from `POST /api/agent/feedback` (MCP `feedback_submit`, `sharkctl feedback`),
  filed under the `SHark ops` project with the account ID, a neutral sender label (`agent token
  tok_…` or `OAuth client tok_…`, never the token's display name), and the
  report. Reports are also stored in the `feedback` table (migration `0031_agent_feedback`), so
  nothing is lost while the webhook is unset. Each account may send 5 an hour and 20 a day.

`compose.yaml` and `shark-materialize-secrets` do not pass `OPS_WEBHOOK_URL`. Enabling it in
production is a separate reviewed change to both, with the URL stored in the application vault.

#### Rolling back across a pending migration

The previous image expects its exact schema and reports 503 against a later migration.
Restore the pre-deploy database that `shark-deploy` captured for the upgrade. Match the
copy to the image being restored, especially when a single deployment applied several
migrations. Deleting ledger rows leaves the schema ahead and breaks the next upgrade.

| Migration being undone | Required pre-migration copy | Expected schema in the copy |
| --- | --- | --- |
| `0034_live_activity_start_registration` | Before 0034, through 0033 with 34 records ending at `1797053290181` | `live_activity_delivery.end_replay_claim` present, `live_activity_start_registration` and `live_activity_operation.legacy_start_accepts` absent |
| `0033_live_activity_recovery` | Before 0033, through 0032 with 33 records ending at `1797050703544` | `device.unregister_secret_hash` present, `live_activity_delivery.end_replay_claim` absent |
| `0032_device_unregister` | Before 0032, through 0031 with 32 records ending at `1796507672171` | `feedback` present, both later columns absent |
| `0031_agent_feedback` | Before 0031, through 0030 with 31 records ending at `1795055014388` | `feedback` and both later columns absent |

Restoring discards every later write, including feedback reports, registrations, sign-outs
and account deletions. Reconcile account and push access before resuming delivery. Reopen
the app to refresh registrations.

- **The deploy succeeded.** The Restic snapshot ID is the `backup_id` in
  `/home/exedev/shark/provenance/<release-sha>.json` (and in `/home/exedev/shark/current` while
  that release is recorded).
- **Migrations ran but the deploy failed its probes.** `shark-deploy` writes no provenance file for the
  attempted SHA, `current` still names the previous deploy, and its rollback restarts the previous
  image, which then reports 503. The copy is still in the `repos/shark-prod` Restic repository as
  `hark.sqlite.pre-<attempted-sha>`, backed up from its staging directory
  `/home/exedev/shark/backup.XXXXXXXX/`. With `RESTIC_REPOSITORY` and `RESTIC_PASSWORD` from the
  `SHark Production Backup` vault item, and the pinned SSH files `shark-restic-backup` uses:

  ```bash
  R=(restic -o "sftp.args=-F /home/exedev/.ssh/config -o UserKnownHostsFile=/home/exedev/.ssh/known_hosts")
  "${R[@]}" snapshots --host shark-prod --tag shark-prod
  "${R[@]}" find --host shark-prod --tag shark-prod 'hark.sqlite.pre-<attempted-sha>'
  "${R[@]}" dump <snapshot-id> '/home/exedev/shark/backup.XXXXXXXX/hark.sqlite.pre-<attempted-sha>' \
    > <scratch-dir>/hark.sqlite.pre-<attempted-sha>
  ```

  `find` prints the snapshot ID and the full staging path to pass to `dump`.

Before restoring either copy, run checkpoint validation against a scratch copy. Use a reviewed
image that knows the migration being undone and verifies ordered timestamps, SQL hashes,
tables and columns for the previous schema.
Older images checked only the count and latest timestamp after the integrity check. The backup
command runs no migrations.

```sh
docker run --rm --volume <scratch-dir>:/restore \
  --env DATABASE_URL=/restore/hark.sqlite.pre-<sha> \
  --env BACKUP_DATABASE_URL=/restore/verified.sqlite \
  <validator-image> node dist/operator/backup-database.js
```

Require `{"ok":true,...}` and confirm the checkpoint matches the intended rollback version.
The validator also accepts intact older prefixes. Then stop the service and restore the validated
copy as `/data/hark.sqlite` in the `shark-data` volume,
removing any leftover `/data/hark.sqlite-wal` and `/data/hark.sqlite-shm` so a failed
container's WAL is not replayed onto the restored file:

```sh
docker run --rm --volume shark-data:/data --volume <scratch-dir>:/restore <previous-image> \
  sh -c 'cp /restore/verified.sqlite /data/hark.sqlite && rm -f /data/hark.sqlite-wal /data/hark.sqlite-shm'
```

Start the previous release and confirm `/api/health` returns 200 before calling the rollback done.

### Watch message drafts: feature rollback

The message-draft API is enabled by default. Set `SHARK_MESSAGE_DRAFTS_ENABLED=false`
and recreate the Shark container **using the same reviewed image digest** to make only
the new agent and Watch draft routes return 404. For Compose installations, append a separate file with
`--file` after the normal Compose file so the disabled environment value reaches
the container:

```yaml
services:
  shark:
    environment:
      SHARK_MESSAGE_DRAFTS_ENABLED: "false"
```

Existing prompts and readiness remain available, and the draft table and all rows
remain in place. This does not cancel a transport operation already claimed by an
external bridge. Do not deploy an older schema-30 image over a migrated schema-31
database, and do not restore a pre-deploy backup over intervening writes as a feature
rollback.
