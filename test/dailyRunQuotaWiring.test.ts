import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import express from 'express';

process.env.NODE_ENV = 'test';
process.env.FIREBASE_SERVICE_ACCOUNT = '';
process.env.GOOGLE_APPLICATION_CREDENTIALS = '';
process.env.TRUST_PROXY = '0';

const [{ default: assessmentRoutes }, { default: pathologyRoutes }, quotaModule] = await Promise.all([
  import('../src/server/routes/assessmentRoutes'),
  import('../src/server/routes/pathologyRoutes'),
  import('../src/server/config/dailyRunQuota'),
]);
const { dailyRunQuota, resolveDailyRunLimit, warnIfQuotaSharesProxyAddress } = quotaModule;
const { requireUsableApiKeyMode } = await import('../src/server/middleware/apiKeyMode');

function routeHandlers(router: express.Router, path: string): unknown[] {
  const layer = (router as any).stack.find((entry: any) => entry.route?.path === path);
  assert.ok(layer, `route ${path} is registered`);
  return layer.route.stack.map((entry: any) => entry.handle);
}

test('both server-key analysis routes run the daily quota after the key-mode check', () => {
  for (const handlers of [
    routeHandlers(assessmentRoutes, '/api/analyze-radiograph'),
    routeHandlers(pathologyRoutes, '/api/segment-pathology'),
  ]) {
    const quotaIndex = handlers.indexOf(dailyRunQuota.middleware);
    assert.ok(quotaIndex >= 0, 'quota middleware is registered');
    const modeIndex = handlers.indexOf(requireUsableApiKeyMode);
    assert.ok(modeIndex >= 0 && modeIndex < quotaIndex, 'key mode is resolved before the quota runs');
  }
});

test('every freshly cached result marks the run as counted before it is sent', () => {
  for (const [file, expected] of [
    ['src/server/routes/assessmentRoutes.ts', 2],
    ['src/server/routes/pathologyRoutes.ts', 1],
  ] as const) {
    const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8');
    const freshSuccesses = source.match(/Cache\.set\(cacheKey,[^\n]*\n/g) ?? [];
    const marked = source.match(/Cache\.set\(cacheKey,[^\n]*\n\s*res\.locals\.dailyRunSucceeded = true;\n\s*res\.write\(/g) ?? [];
    assert.equal(freshSuccesses.length, expected, `${file}: fresh success paths`);
    assert.equal(marked.length, expected, `${file}: each fresh success sets dailyRunSucceeded before writing`);
  }
});

test('DAILY_RUN_LIMIT accepts whole numbers and warns on anything else', () => {
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  assert.equal(resolveDailyRunLimit(undefined, warn), 5);
  assert.equal(resolveDailyRunLimit('  ', warn), 5);
  assert.equal(resolveDailyRunLimit('0', warn), 0);
  assert.equal(resolveDailyRunLimit('12', warn), 12);
  assert.equal(warnings.length, 0);
  for (const raw of ['off', '-1', '5.0']) assert.equal(resolveDailyRunLimit(raw, warn), 5);
  assert.equal(warnings.length, 3);
});

test('production warns when the cap is on but client IPs are not trusted', () => {
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  const app = express();
  app.set('trust proxy', false);
  assert.equal(warnIfQuotaSharesProxyAddress(app, { limit: 5, isProduction: true, warn }), true);
  assert.equal(warnIfQuotaSharesProxyAddress(app, { limit: 5, isProduction: false, warn }), false);
  assert.equal(warnIfQuotaSharesProxyAddress(app, { limit: 0, isProduction: true, warn }), false);
  app.set('trust proxy', 1);
  assert.equal(warnIfQuotaSharesProxyAddress(app, { limit: 5, isProduction: true, warn }), false);
  assert.equal(warnings.length, 1);
});
