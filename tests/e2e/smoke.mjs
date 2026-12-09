// End-to-end smoke test of the production build, started exactly like Hostinger starts it (require('./server.js')).
// Signs in, walks every workspace on desktop and mobile, creates an order through the UI, and fails on any
// console error, CSP violation or failed request. Screenshots go to test-results/.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const port = 4300 + Math.floor(Math.random() * 500);
const base = `http://localhost:${port}`;
const dataDir = mkdtempSync(join(tmpdir(), 'ueop-e2e-'));
const out = 'test-results';
mkdirSync(out, { recursive: true });
const admin = { email: 'admin@ueop.test', password: 'E2e-admin-password-1' };

// Hostinger (LiteSpeed lsnode.js) loads the entry file with require(), so start it the same way.
const server = spawn(process.execPath, ['-e', "require('./server.js')"], {
  env: {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    UEOP_DATA_DIR: dataDir,
    UEOP_SECRET_KEY: 'e2e-secret-key-0123456789abcdef0123456789',
    UEOP_BOOTSTRAP_ADMIN_EMAIL: admin.email,
    UEOP_BOOTSTRAP_ADMIN_PASSWORD: admin.password,
    UEOP_SEED_DEMO: 'true',
    UEOP_TRUST_PROXY: 'false',
    LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

async function waitReady() {
  const started = Date.now();
  let listeningAt = null;
  while (Date.now() - started < 20_000) {
    try {
      const live = await fetch(`${base}/api/health/live`);
      if (live.ok && listeningAt === null) listeningAt = Date.now() - started;
      const res = await fetch(`${base}/api/health/ready`);
      if (res.ok) return { listeningAt, ready: await res.json() };
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Server not ready in 20 s.\n${serverLog}`);
}

const WORKSPACES = [
  ['command', 'Command Centre'],
  ['orders', 'Orders'],
  ['inventory', 'Inventory'],
  ['transfers', 'Transfers'],
  ['approvals', 'Approvals'],
  ['integrations', 'Integrations'],
  ['catalog', 'Catalogue'],
  ['admin', 'Administration'],
  ['audit', 'Audit trail'],
];

async function session(browser, viewport, label) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const problems = [];
  page.on('console', (msg) => msg.type() === 'error' && problems.push(`console: ${msg.text()}`));
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`));
  page.on('response', (res) => res.status() >= 500 && problems.push(`HTTP ${res.status()} ${res.url()}`));
  await page.goto(base);
  await page.getByLabel('Work email').fill(admin.email);
  await page.getByLabel('Password').fill(admin.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Command Centre' }).waitFor();
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(out, `${label}-command-centre.png`), fullPage: true });
  return { context, page, problems };
}

let exitCode = 0;
try {
  const { listeningAt, ready } = await waitReady();
  console.log(`listening after ${listeningAt} ms; ready: ${ready.status}, commit ${ready.commit}`);
  check(listeningAt !== null && listeningAt < 3000, `server must listen within 3 s (took ${listeningAt} ms)`);
  check(ready.checks.webAdmin === 'ok', 'web admin must be built');

  const browser = await chromium.launch();
  const desktop = await session(browser, { width: 1440, height: 900 }, 'desktop');
  const { page } = desktop;
  check(await page.locator('.position-total').isVisible(), 'stock position strip renders');

  for (const [path, heading] of WORKSPACES) {
    await page.goto(`${base}/#/${path}`);
    await page.getByRole('heading', { name: heading, level: 1 }).waitFor({ timeout: 5000 });
    await page.waitForTimeout(300);
    if (['orders', 'inventory', 'integrations'].includes(path)) {
      await page.screenshot({ path: join(out, `desktop-${path}.png`), fullPage: false });
    }
  }

  // Create an order through the UI and open it.
  await page.goto(`${base}/#/orders`);
  await page.getByRole('button', { name: 'Create order' }).click();
  await page
    .getByRole('dialog')
    .getByLabel(/^Sales channel/)
    .selectOption({ index: 0 });
  await page
    .getByRole('dialog')
    .getByLabel(/^Quantity/)
    .fill('2');
  await page
    .getByRole('dialog')
    .getByLabel(/^Payment/)
    .selectOption('paid');
  await page.getByRole('dialog').getByRole('button', { name: 'Create order' }).click();
  await page.locator('.toast').first().waitFor();
  const toast = await page.locator('.toast').first().innerText();
  check(/created/i.test(toast), `order creation toast, got "${toast}"`);
  await page.locator('.drawer').waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(out, 'desktop-order-drawer.png') });

  const mobile = await session(browser, { width: 390, height: 844 }, 'mobile');
  await mobile.page.getByRole('button', { name: 'Menu' }).click();
  await mobile.page.getByRole('link', { name: 'Inventory' }).click();
  await mobile.page.getByRole('heading', { name: 'Inventory', level: 1 }).waitFor();
  await mobile.page.screenshot({ path: join(out, 'mobile-inventory.png') });

  for (const s of [desktop, mobile]) {
    for (const problem of s.problems) failures.push(problem);
    await s.context.close();
  }
  await browser.close();
} catch (error) {
  failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  server.kill('SIGTERM');
  await new Promise((r) => server.once('exit', r));
  rmSync(dataDir, { recursive: true, force: true });
}

if (/"level":"error"/.test(serverLog))
  failures.push(
    `server logged errors:\n${serverLog
      .split('\n')
      .filter((l) => l.includes('"error"'))
      .join('\n')}`,
  );
if (failures.length) {
  console.error(`E2E smoke test failed:\n- ${failures.join('\n- ')}`);
  exitCode = 1;
} else {
  console.log('E2E smoke test passed: sign-in, every workspace, order creation, desktop and mobile.');
}
process.exit(exitCode);
