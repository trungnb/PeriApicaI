import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';

import { createDailyRunQuota } from '../src/server/config/dailyRunQuota';

let clock = Date.parse('2026-12-07T10:00:00+07:00');
const quota = createDailyRunQuota({ limit: 2, now: () => clock });

const app = express();
app.use(express.json());
app.post('/run', (req, res, next) => {
  res.locals.apiKeyMode = { apiKeyOption: req.body.apiKeyOption || 'system' };
  next();
}, quota.middleware, (req, res) => {
  if (req.body.fail) {
    res.status(500).json({ success: false });
    return;
  }
  if (!req.body.cached) res.locals.dailyRunSucceeded = true;
  res.json({ success: true });
});

let server: ReturnType<typeof app.listen>;
let baseUrl = '';

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await once(server, 'close');
});

beforeEach(() => {
  quota.reset();
  clock = Date.parse('2026-12-07T10:00:00+07:00');
});

async function run(body: Record<string, unknown> = {}) {
  const response = await fetch(`${baseUrl}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

test('blocks the run after the daily limit with a 429 and a reset notice', async () => {
  assert.equal((await run()).status, 200);
  assert.equal((await run()).status, 200);
  const blocked = await run({ language: 'EN' });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.data.errorType, 'DAILY_LIMIT_REACHED');
  assert.equal(blocked.data.isQuotaExhausted, true);
  assert.match(blocked.data.userMessage, /2 runs per day/);
});

test('does not count failed or cached runs', async () => {
  assert.equal((await run({ fail: true })).status, 500);
  assert.equal((await run({ cached: true })).status, 200);
  assert.equal((await run()).status, 200);
  assert.equal((await run()).status, 200);
  assert.equal((await run()).status, 429);
});

test('does not limit runs that use the user own API key', async () => {
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await run({ apiKeyOption: 'custom' })).status, 200);
  }
  assert.equal((await run()).status, 200);
});

test('resets at midnight in Vietnam time', async () => {
  await run();
  await run();
  assert.equal((await run()).status, 429);
  clock = Date.parse('2026-12-07T23:59:00+07:00');
  assert.equal((await run()).status, 429);
  clock = Date.parse('2026-12-08T00:01:00+07:00');
  assert.equal((await run()).status, 200);
});
