// Playwright Chromium integration check for the browser entry
// (spec 12.1): real Chromium, real bundle, fake upstream capturing
// OTLP/JSON. Playwright is not a package dependency in Phase 2, so
// install it separately and point SPECTRO_PLAYWRIGHT_PATH at it, or
// run where `playwright` resolves:
//
//   SPECTRO_PLAYWRIGHT_PATH=/path/to/node_modules/playwright/index.mjs \
//     node scripts/playwright-browser-check.mjs
//
// Firefox/WebKit are Phase 3 matrix items and are not faked here.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function loadPlaywright() {
  const candidates = [
    process.env['SPECTRO_PLAYWRIGHT_PATH'],
    'playwright',
    'playwright-core',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return await import(candidate.startsWith('/') ? pathToFileURL(candidate).href : candidate);
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error('playwright not found; install it separately and set SPECTRO_PLAYWRIGHT_PATH');
}

async function bundleBrowserEntry() {
  const dir = mkdtempSync(join(tmpdir(), 'spectro-pw-'));
  const input = join(dir, 'entry.js');
  writeFileSync(
    input,
    `import * as spectro from ${JSON.stringify(join(root, 'dist/browser/index.js'))};\n` +
      'globalThis.__spectro = spectro;\n',
  );
  const result = await build({
    root: dir,
    logLevel: 'warn',
    build: {
      write: false,
      minify: true,
      target: 'es2022',
      rollupOptions: { input },
    },
  });
  const outputs = Array.isArray(result) ? result.flatMap((entry) => entry.output) : result.output;
  return outputs
    .filter((output) => output.type === 'chunk')
    .map((chunk) => chunk.code)
    .join('\n');
}

const bundle = await bundleBrowserEntry();
const received = [];
let apiTraceparent = null;

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    if (url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(
        '<!doctype html><html><head><title>Example</title></head><body>' +
          '<h1>Example service</h1><button id="checkout" data-spectro-action="checkout">Pay</button>' +
          '<script type="module" src="/bundle.js"></script></body></html>',
      );
      return;
    }
    if (url.pathname === '/bundle.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end(bundle);
      return;
    }
    if (url.pathname === '/api/data') {
      apiTraceparent = request.headers['traceparent'] ?? null;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
      return;
    }
    if (url.pathname.startsWith('/__spectro/v1/')) {
      received.push({
        path: url.pathname,
        query: url.search,
        clientHeader: request.headers['x-spectro-client'] ?? null,
        contentType: request.headers['content-type'] ?? null,
        body,
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    response.writeHead(404);
    response.end();
  });
});

await new Promise((resolveListen) => {
  server.listen(0, '127.0.0.1', resolveListen);
});
const { port } = server.address();
const origin = `http://127.0.0.1:${port}`;

const { chromium } = await loadPlaywright();
const executablePath = process.env['SPECTRO_CHROMIUM_PATH'];
const browser = await chromium.launch(executablePath === undefined ? {} : { executablePath });

function decodeAll() {
  const logs = [];
  const spans = [];
  for (const entry of received) {
    const parsed = JSON.parse(entry.body);
    for (const resource of parsed.resourceLogs ?? []) {
      for (const scope of resource.scopeLogs ?? []) {
        logs.push(...(scope.logRecords ?? []));
      }
    }
    for (const resource of parsed.resourceSpans ?? []) {
      for (const scope of resource.scopeSpans ?? []) {
        spans.push(...(scope.spans ?? []));
      }
    }
  }
  return { logs, spans };
}

function attributesOf(record) {
  const result = {};
  for (const attribute of record.attributes ?? []) {
    const value = attribute.value ?? {};
    result[attribute.key] =
      value.stringValue ??
      value.boolValue ??
      value.doubleValue ??
      (value.intValue === undefined ? undefined : Number(value.intValue));
  }
  return result;
}

const checks = [];
function check(name, condition, detail = '') {
  checks.push({ name, ok: condition === true, detail });
  if (condition !== true) {
    console.error(`FAIL ${name} ${detail}`);
  } else {
    console.log(`ok ${name}${detail ? ` (${detail})` : ''}`);
  }
}

try {
  const page = await browser.newPage();
  page.on('pageerror', (error) => {
    console.error('pageerror', error.message);
  });
  await page.goto(origin);
  await page.waitForFunction(() => globalThis.__spectro !== undefined);
  const diagnostics = await page.evaluate(async () => {
    const spectro = globalThis.__spectro;
    const guard = spectro.init({ serviceName: 'example-service', release: '1.2.3' });
    spectro.setUser({ id: 'user-123' });
    spectro.logger.info('browser log line', { apiKey: 'example-secret' });
    await spectro.traced('example.operation', async () => {
      await fetch('/api/data?token=secret-value');
    });
    document.querySelector('#checkout')?.click();
    spectro.captureException(new Error('browser failure example'));
    history.pushState({}, '', '/items/98765');
    await new Promise((resolveWait) => {
      setTimeout(resolveWait, 700);
    });
    await guard.flush();
    return guard.diagnostics();
  });
  await page.waitForTimeout(300);

  let { logs, spans } = decodeAll();
  const eventNames = logs.map((record) => record.eventName).filter(Boolean);
  check('navigation event received', eventNames.includes('spectro.browser.navigation'));
  check('user action event received', eventNames.includes('spectro.browser.user_action'));
  check('error event received', eventNames.includes('spectro.browser.error'));
  check(
    'web vital event received',
    eventNames.includes('spectro.browser.web_vital'),
    eventNames.join(','),
  );
  const logBodies = logs.map((record) => record.body?.stringValue);
  check('logger record received', logBodies.includes('browser log line'));
  const spanNames = spans.map((span) => span.name);
  check('manual span received', spanNames.includes('example.operation'), spanNames.join(','));
  check('fetch span received', spanNames.includes('HTTP GET'));
  check(
    'traceparent propagated to API',
    typeof apiTraceparent === 'string' && /-01$/.test(apiTraceparent),
    String(apiTraceparent),
  );
  const allBodies = received.map((entry) => entry.body).join('');
  check('secret redacted on the wire', !allBodies.includes('example-secret'));
  check('query secret stripped', !allBodies.includes('secret-value'));
  check(
    'x-spectro-client header on fetch exports',
    received.every((entry) => entry.query !== '' || entry.clientHeader === '1'),
  );
  const action = logs.find((record) => record.eventName === 'spectro.browser.user_action');
  check(
    'user action has label, no text',
    attributesOf(action ?? {})['spectro.action.label'] === 'checkout' &&
      !JSON.stringify(action ?? {}).includes('Pay'),
  );
  console.log('diagnostics', JSON.stringify(diagnostics));

  // Final flush: queue a record, hide the page, expect a beacon
  // carrying the spectro-beacon marker.
  const beforeFinal = received.length;
  await page.evaluate(() => {
    globalThis.__spectro.logger.info('final flush record');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(500);
  const finalEntries = received.slice(beforeFinal);
  check(
    'final flush beacon received with marker',
    finalEntries.some((entry) => entry.query === '?spectro-beacon=1'),
    JSON.stringify(finalEntries.map((entry) => entry.query)),
  );
  ({ logs } = decodeAll());
  check(
    'final flush record delivered',
    logs.some((record) => record.body?.stringValue === 'final flush record'),
  );

  // Consent-off page: zero network until grant.
  const consentPage = await browser.newPage();
  await consentPage.goto(origin);
  await consentPage.waitForFunction(() => globalThis.__spectro !== undefined);
  const beforeConsent = received.length;
  await consentPage.evaluate(async () => {
    const spectro = globalThis.__spectro;
    const guard = spectro.init({ serviceName: 'example-service', enabled: false });
    spectro.logger.info('pre-consent');
    spectro.captureException(new Error('pre-consent error'));
    await guard.flush();
  });
  await consentPage.waitForTimeout(300);
  check('consent off sends nothing', received.length === beforeConsent);
  await consentPage.evaluate(async () => {
    const spectro = globalThis.__spectro;
    spectro.setEnabled(true);
    spectro.logger.info('post-consent');
    await spectro.diagnostics();
  });
  await consentPage.waitForTimeout(300);
  const consentBodies = received
    .slice(beforeConsent)
    .map((entry) => entry.body)
    .join('');
  check('no backfill after grant', !consentBodies.includes('pre-consent'));
} finally {
  await browser.close();
  server.close();
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`playwright chromium check: ${checks.length - failed.length}/${checks.length} passed`);
if (failed.length > 0) {
  process.exit(1);
}
