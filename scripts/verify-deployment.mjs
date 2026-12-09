// Post-deploy check used by the promote workflow and by people:
//   node scripts/verify-deployment.mjs https://ixinutra.in [expected-commit]
// Waits until /api/health/ready answers 200 (and reports the expected commit, if given), then checks
// that the web admin loads and security headers are present.
const [base = process.env.UEOP_PUBLIC_URL, expected = ''] = process.argv.slice(2);
if (!base) {
  console.error('Usage: node scripts/verify-deployment.mjs <url> [expected-commit]');
  process.exit(1);
}
const deadline = Date.now() + Number(process.env.VERIFY_TIMEOUT_MS ?? 600_000);
let last = '';
while (Date.now() < deadline) {
  try {
    const res = await fetch(new URL('/api/health/ready', base), { headers: { 'cache-control': 'no-cache' } });
    const body = await res.json().catch(() => ({}));
    last = `${res.status} ${body.status ?? ''} commit=${body.commit ?? '?'}`;
    // Hostinger may build without git metadata (commit "unknown"); then require a process that started after the push.
    const pushedAt = Number(process.env.PUSHED_AT ?? 0);
    const restartedAfterPush =
      pushedAt > 0 && Date.now() - (body.uptimeSeconds ?? Infinity) * 1000 > pushedAt;
    const commitOk =
      !expected ||
      String(body.commit).startsWith(expected) ||
      (body.commit === 'unknown' && restartedAfterPush);
    if (res.ok && commitOk) {
      const page = await fetch(base);
      const html = await page.text();
      const csp = page.headers.get('content-security-policy');
      if (!page.ok || !html.includes('id="root"')) throw new Error(`web admin did not load (${page.status})`);
      if (!csp) throw new Error('Content-Security-Policy header missing');
      console.log(`Deployment verified: ${base} is ready on commit ${body.commit} (${body.environment}).`);
      process.exit(0);
    }
  } catch (error) {
    last = error.message;
  }
  await new Promise((r) => setTimeout(r, 10_000));
}
console.error(`Deployment not verified before timeout. Last answer: ${last}`);
process.exit(1);
