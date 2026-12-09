# Operations runbook

## Daily checks (five minutes)

1. **Command Centre → Needs attention.** Every item links to the workspace that fixes it.
2. `https://ixinutra.in/api/health/ready`: `status: ready`, every worker job `last_status: ok` and recent, the latest backup listed under `checks.backups`.
3. **Integrations:** no failed events, backlog near zero, each website's _Last event_ recent.

## Health endpoints

| Endpoint            | Meaning                                                                                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/health/live`  | Process is up (answers even while starting)                                                                                                                                 |
| `/api/health/ready` | Database reachable, migrations applied, data folder writable, configuration complete, web admin built. Includes version, commit, uptime, last backups and worker heartbeats |
| `/api/metrics`      | Prometheus metrics (needs `UEOP_METRICS_TOKEN`); alert rules in `infrastructure/monitoring/alerts.yml`                                                                      |

Logs are JSON lines in hPanel → the web app → Runtime logs. Search for `"level":"error"` or a request id from an error message.

## Runbooks

### A website event failed (dead letter)

1. Integrations → Incoming events → status _Failed_. Open the event: _Result_ shows the reason.
2. Usual causes: an unmapped website SKU (map it in Catalogue), an invalid payload (fix the website and resend with a **new** event id), or an unsupported version.
3. After fixing the cause, select **Replay**. Replays are safe: the order is created once and stock is never reserved twice. Each replay is in the audit trail.

### Website was down or UEOP was unreachable

The website should keep unsent events and retry them with the same ids. UEOP stores each once and processes them in order of arrival. Watch the backlog fall in Integrations. If stock looks wrong afterwards, ask the website for an `inventory.reported` event and check _Stock mismatches_.

### Reconciliation found mismatches

1. Run reconciliation again from the Command Centre to rule out a race with a running job.
2. If it persists, stop changes for the affected SKU, export the ledger for that position (Inventory → row → ledger), and find the edit that bypassed the ledger. Usually this is a manual database edit; check the audit trail and hPanel access logs.
3. Correct it with an **adjustment with a reason** (approval applies), never by editing tables. Record the incident.

### Orders stuck on hold or allocations older than 72 hours

On hold: payment pending or failed, or reservation expired. Update the payment or select **Resume**. Stuck allocations: confirm with the warehouse; dispatch, or cancel to release stock.

### Rotate a website's secret

Integrations → select the channel → **Rotate the webhook secret**. The old secret stops working at once, so update the website's environment variable at the same time.

### Backups and restore

- Automatic: every `UEOP_BACKUP_INTERVAL_HOURS` (default 24), the worker writes an encrypted, integrity-checked snapshot to `$HOME/ueop-data/backups` and keeps `UEOP_BACKUP_RETENTION_DAYS` (default 14; at least the last 3 are always kept). Hostinger's own daily account backups include this folder.
- Manual, over SSH: `node scripts/backup.mjs` (create and verify), `node scripts/backup.mjs list`, `node scripts/backup.mjs verify <file>`.
- **Restore:** `node scripts/backup.mjs restore <file>` writes a decrypted copy next to the live database. Stop the app (hPanel → Stop), move `ueop.sqlite`, `ueop.sqlite-wal` and `ueop.sqlite-shm` aside, rename the restored file to `ueop.sqlite`, start the app, check `/api/health/ready` and run reconciliation.
- **Monthly restore test:** restore the newest backup into staging and run reconciliation. CI also proves backup → restore on every commit.
- Targets: **RPO 24 h** (set `UEOP_BACKUP_INTERVAL_HOURS=6` for 6 h), **RTO 1 h**. Copy one backup a week off Hostinger, for example to Google Drive.

### App will not start on Hostinger

| Symptom                                                             | Check                                                                                                                                                          |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/health/ready` says `setup_required`                           | Add the missing environment variable listed under `checks.setup`                                                                                               |
| Build failed                                                        | Build log in hPanel: the build command must be `npm run build`, Node 22+                                                                                       |
| 503 `starting` that never ends                                      | Runtime logs show `startup failed`, often an unwritable data folder or a changed migration                                                                     |
| "needs Node.js 22.13"                                               | Pick Node 22 or 24 in hPanel                                                                                                                                   |
| `ERR_REQUIRE_ASYNC_MODULE` in runtime logs                          | Hostinger loads `server.js` with `require()` (LiteSpeed lsnode.js). The entry file must not use top-level `await`; the e2e test starts the server the same way |
| Hostinger's own "503 Service Unavailable" page instead of UEOP JSON | The Node process is not running: read the runtime logs (hPanel → the app → Runtime logs)                                                                       |

## Incident response

1. **Triage:** decide whether stock or orders could be wrong (severity 1), integrations are delayed (severity 2), or only the UI is affected (severity 3).
2. **Contain:** pause the affected channel (Integrations → channel → Paused) so events queue instead of processing. Roll back the deployment if a release caused it.
3. **Recover:** fix, replay dead letters, run reconciliation, and compare with the website.
4. **Learn:** within 48 hours, write a short post-incident note (timeline, cause, fix, prevention) in `docs/runbooks/incidents/`.

The secret key lives in `UEOP_SECRET_KEY` if that variable is set, otherwise in `$HOME/ueop-data/secret.key`, which UEOP creates on first start (`/api/health/ready` shows which one is in use). It cannot be rotated in place yet (KI-008). If it leaks, rotate every website secret and treat existing backups as exposed. Never delete `secret.key` while the database exists: the app would create a new key and could no longer read the channel secrets or backups.
