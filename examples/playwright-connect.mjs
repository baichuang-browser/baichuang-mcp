/**
 * Example: Start an isolated Baichuang browser profile via the local API
 * and attach Playwright over CDP.
 *
 * Prerequisites:
 *   npm install playwright-core
 *   BAICHUANG_API_KEY=<your_key> BAICHUANG_PROFILE_ID=<id_or_serial> node examples/playwright-connect.mjs
 */

const API_BASE = (process.env.BAICHUANG_API_BASE || 'http://127.0.0.1:18080').replace(/\/+$/, '');
const API_KEY = (process.env.BAICHUANG_API_KEY || '').trim();
const PROFILE_ID = (process.env.BAICHUANG_PROFILE_ID || '').trim();

if (!API_KEY || !PROFILE_ID) {
  console.error('Set BAICHUANG_API_KEY and BAICHUANG_PROFILE_ID before running this example.');
  process.exit(1);
}

async function api(method, path, body) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      'Accept': 'application/json',
      'Authorization': `Bearer ${API_KEY}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const json = await res.json();
  if (!res.ok || (typeof json.code === 'number' && json.code !== 0)) {
    throw new Error(json.msg || json.error || `HTTP ${res.status}`);
  }
  return json.data;
}

async function main() {
  const { chromium } = await import('playwright-core');
  const started = await api('POST', `/api/profiles/${encodeURIComponent(PROFILE_ID)}/start`, {});
  const wsOrHttp = started.ws || started.cdp_url || `http://127.0.0.1:${started.debug_port}`;
  console.log(`Connected profile ${PROFILE_ID} -> ${wsOrHttp}`);

  const browser = await chromium.connectOverCDP(wsOrHttp);
  try {
    const context = browser.contexts()[0] || await browser.newContext();
    const page = context.pages()[0] || await context.newPage();
    await page.goto('https://example.com', { waitUntil: 'domcontentloaded' });
    console.log('Page title:', await page.title());
  } finally {
    await browser.close();
    await api('POST', `/api/profiles/${encodeURIComponent(PROFILE_ID)}/stop`, {});
    console.log(`Stopped profile ${PROFILE_ID}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
