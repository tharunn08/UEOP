# Deployment guide (Hostinger Node.js web app)

## Environments

| Environment       | Where                                            | Branch          | Data folder               | Purpose                                       |
| ----------------- | ------------------------------------------------ | --------------- | ------------------------- | --------------------------------------------- |
| Local development | your machine                                     | any             | `./.data`                 | `npm run dev` with `UEOP_SEED_DEMO=true`      |
| Automated testing | GitHub Actions                                   | every push / PR | in-memory                 | CI quality gates                              |
| Staging           | `staging.ixinutra.in` (second Hostinger web app) | `staging`       | `$HOME/ueop-data-staging` | Verify a release with demo or anonymised data |
| Production        | `ixinutra.in`                                    | `production`    | `$HOME/ueop-data`         | Real operations                               |

Each environment has its own database, its own secret key, its own admin and its own website secrets. Production data is never copied to staging without approval and anonymisation.

## First deployment of ixinutra.in

1. **hPanel → Websites → Add website → Node.js web app → GitHub.** Connect GitHub and choose `tharunn08/UEOP`, branch **`production`**.
2. Build settings:
   - Framework preset: _Other_ (Express-style server)
   - Node.js version: **22** (24 also works; the app needs 22.13 or newer)
   - Package manager: npm
   - Build command: **`npm run build`**
   - Entry file: **`server.js`**
   - Output directory: leave empty
3. Environment variables (the keys are pre-filled from `.env.example`). Fill in:

   | Key                             | Value                                                             |
   | ------------------------------- | ----------------------------------------------------------------- |
   | `NODE_ENV`                      | `production`                                                      |
   | `UEOP_BOOTSTRAP_ADMIN_EMAIL`    | your admin email                                                  |
   | `UEOP_BOOTSTRAP_ADMIN_PASSWORD` | a strong temporary password (12+ characters, letters and numbers) |
   | `UEOP_SEED_DEMO`                | `true` for the first look, `false` before real data               |
   | `UEOP_PUBLIC_URL`               | `https://ixinutra.in`                                             |
   | `UEOP_TRUST_PROXY`              | `true`                                                            |

   Leave the remaining keys empty to use the defaults, including `UEOP_SECRET_KEY`: on its first start UEOP creates a 64-character key in `$HOME/ueop-data/secret.key` (owner-only permissions) and uses it from then on. Nobody has to generate or type one.

   **Copy that key to your password manager once** (hPanel → Files → File Manager → `domains/ixinutra.in/ueop-data/secret.key`). Backups and website secrets cannot be decrypted without it, so the copy is what lets you restore if the server is ever lost. To manage the key yourself instead, set `UEOP_SECRET_KEY` (32+ characters) before the first start; the variable always wins over the file. Never change or delete the key once data exists (KI-008).

4. Choose the domain **ixinutra.in**, enable SSL, and click **Deploy**.
5. Check `https://ixinutra.in/api/health/ready`. It should answer `"status": "ready"` with `"secretKey": "file"` (or `"environment"`) and, once the bootstrap variables are set, `"adminAccount": "present"`. `"setup"` in the checks lists anything still missing.
6. Sign in at `https://ixinutra.in`, change your password (Administration → Change my password), then **delete `UEOP_BOOTSTRAP_ADMIN_PASSWORD`** from hPanel and redeploy.
7. Or verify from any machine: `node scripts/verify-deployment.mjs https://ixinutra.in`.

The app starts listening within about 0.2 s and runs migrations after that. The database and the key file are created in `$HOME/ueop-data` on first start. Redeploys and rollbacks never touch it.

## Releasing (after the first deployment)

```text
feature/* ──PR──▶ main ──Promote release (staging)──▶ staging ──Promote release (production)──▶ production
                    CI must be green               Hostinger builds staging            Hostinger builds ixinutra.in
```

1. Open a pull request into `main`. CI must pass and a reviewer approves.
2. Actions → **Promote release** → environment `staging`, ref `main`. The workflow checks that CI passed on that exact commit, fast-forwards `staging`, and verifies the staging URL.
3. Test on staging. Then **Promote release** → `production` with the same commit. It refuses any commit that staging is not running, tags `release-<date>-<sha>`, and waits until `ixinutra.in` reports ready.

Repository settings to make this enforceable (Settings):

- **Branches:** protect `main` (require a pull request and the status checks _Format, types, migrations, tests, build, browser smoke_, _Secret scan_, _Container build and vulnerability scan_). Protect `staging` and `production` so that only GitHub Actions can push.
- **Environments:** create `staging` and `production`. Add yourself as a required reviewer on `production`.
- **Variables:** `PRODUCTION_URL=https://ixinutra.in`, `STAGING_URL=https://staging.ixinutra.in`. Set `REQUIRE_STAGING=false` only until the staging site exists.

## Rollback

1. **hPanel → the web app → Deployments → Rollback** to the previous build. Data is untouched, because it lives outside the build folder.
2. Migrations are additive (expand first, contract later), so the previous release runs against the newer schema. A migration that cannot satisfy this needs a reviewed recovery plan before it merges (`scripts/check-migrations.mjs` enforces the marker).
3. Fix forward with a new commit through the normal release path.

## Staging site

Add a second Node.js web app for `staging.ixinutra.in` on branch `staging`, with the same build settings and `NODE_ENV=production`, **`UEOP_ENV=staging`** (data then goes to `$HOME/ueop-data-staging`), its own `UEOP_SECRET_KEY` and `UEOP_SEED_DEMO=true`.

## Other ways to run

- Docker: `cp .env.example .env`, fill it in, then `docker compose up --build` runs the API and a separate worker sharing a volume. `--profile monitoring` adds Prometheus.
- Any Node 22 host: `npm install && npm run build && node server.js`.
