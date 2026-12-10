// End-to-end smoke test of the production build, started exactly like Hostinger starts it (require('./server.js')).
// Signs in, walks every workspace on desktop and mobile, creates an order through the UI, and fails on any
// console error, CSP violation or failed request. Screenshots go to test-results/.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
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

/** A real 2 × 2 PNG (blue), built with zlib so the browser can decode it. */
function tinyPng() {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(2, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.from([0, 0x2f, 0x6f, 0xeb, 0x2f, 0x6f, 0xeb]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat([row, row]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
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

  // Product master: open a product, walk every tab, save an edit, upload an image.
  await page.goto(`${base}/#/catalog`);
  await page.getByRole('heading', { name: 'Catalogue', level: 1 }).waitFor();
  await page.getByRole('row', { name: /UEOP-P\d+ Iron Gummies/ }).click();
  await page.locator('.drawer').getByRole('tab', { name: 'Details' }).waitFor();
  check(
    /UEOP-P\d{3}/.test(await page.locator('.drawer-sub').innerText()),
    'product code shows in the editor',
  );
  for (const tab of ['Variants and prices', 'Images', 'HSN and GST', 'Websites', 'History', 'Details']) {
    await page.getByRole('tab', { name: tab }).click();
    await page.waitForTimeout(150);
  }
  await page
    .getByLabel('Short description')
    .fill('Iron with folic acid in a lychee gummy. Edited by the smoke test.');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.locator('.toast', { hasText: 'Saved as version 2' }).waitFor();
  await page.getByRole('tab', { name: 'Images' }).click();
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'front.png', mimeType: 'image/png', buffer: tinyPng() });
  await page.locator('.media-card img').first().waitFor();
  const loaded = await page
    .locator('.media-card img')
    .first()
    .evaluate((img) => img.complete && img.naturalWidth > 0);
  check(loaded, 'uploaded image is served and displays');
  await page.getByRole('tab', { name: 'Websites' }).click();
  await page.getByText('Waiting for sync').first().waitFor();
  await page.getByRole('tab', { name: 'History' }).click();
  await page.getByRole('cell', { name: 'Added image front.png' }).waitFor();
  await page.screenshot({ path: join(out, 'desktop-product-editor.png') });
  await page.goto(`${base}/#/catalog`);
  check((await page.locator('table img.thumb').count()) >= 1, 'catalogue list shows the main image');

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
  console.log(
    'E2E smoke test passed: sign-in, every workspace, order creation, product editor and image upload, desktop and mobile.',
  );
}
process.exit(exitCode);
