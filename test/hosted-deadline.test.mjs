import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../worker/index.mjs';
import { runDraftProvider } from '../dist/provider.js';
import { HOSTED_DEADLINE_MS } from '../dist/hosted-contract.js';
import { fakeEnvironment, requestData, wireRequest, responseData } from './hosted-worker-helpers.mjs';

// Exercise the real Worker and client deadline with fake inference and bounded wire delays.
// This does not contact a service or establish that a real binding can be cancelled.
async function boundary(t, { delay = Infinity, error = false, drop = false, cancelAt } = {}) {
  const f = fakeEnvironment({ infer: async () => {
    if (delay === Infinity) return new Promise(() => {});
    await new Promise(resolve => setTimeout(resolve, delay));
    if (error) throw new Error('Synthetic upstream failure');
    return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(responseData()) } }] };
  } });
  const controller = new AbortController();
  let time = 0, dispatches = 0, headers, returnedAt, outcome;
  const transport = (json, { signal }) => new Promise((resolve, reject) => {
    dispatches++;
    signal.addEventListener('abort', () => reject(new Error('Client stopped waiting')), { once: true });
    setTimeout(() => {
      void worker.fetch(wireRequest(json), f.env).then(response => {
        if (drop) return;
        setTimeout(() => {
          if (signal.aborted) return;
          headers = response.status;
          if (!response.ok) reject(new Error('Controlled service failure'));
          else void response.text().then(resolve, reject);
        }, 100);
      });
    }, 100);
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = runDraftProvider(JSON.stringify(requestData()), transport, {
      timeoutMs: HOSTED_DEADLINE_MS, signal: controller.signal, isCurrent: () => true,
    }).then(() => { outcome = 'success'; returnedAt = time; }, error => { outcome = error.code; returnedAt = time; });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    await flush();
    if (cancelAt !== undefined) setTimeout(() => controller.abort(), cancelAt);
    for (time = 50; time <= 18_000; time += 50) { t.mock.timers.tick(50); await flush(); }
    await pending;
    assert.equal(dispatches, 1);
    assert.equal(f.calls.length, 1);
    assert.equal(f.storage.values.get('admitted'), 1);
    return { outcome, headers, returnedAt };
  } finally { t.mock.timers.reset(); }
}

test('a Worker timeout reaches the client before its unchanged deadline', async t => {
  const result = await boundary(t);
  assert.equal(HOSTED_DEADLINE_MS, 15_000);
  assert.equal(result.headers, 504);
  assert.equal(result.outcome, 'transport');
  assert.ok(result.returnedAt < HOSTED_DEADLINE_MS);
});
test('a reply before the processing deadline is accepted', async t => {
  assert.deepEqual(await boundary(t, { delay: 9_000 }), { outcome: 'success', headers: 200, returnedAt: 9_200 });
});
test('a late successful binding result cannot replace the earlier timeout', async t => {
  const result = await boundary(t, { delay: 12_000 });
  assert.equal(result.headers, 504);
  assert.equal(result.outcome, 'transport');
});
test('an upstream error just before the Worker deadline reaches the client', async t => {
  const result = await boundary(t, { delay: 9_850, error: true });
  assert.deepEqual(result, { outcome: 'transport', headers: 503, returnedAt: 10_050 });
});
test('an upstream error near the client deadline is preceded by a controlled Worker timeout', async t => {
  const result = await boundary(t, { delay: 14_850, error: true });
  assert.equal(result.headers, 504);
  assert.equal(result.outcome, 'transport');
  assert.ok(result.returnedAt < HOSTED_DEADLINE_MS);
});
test('lost response delivery still ends at the client deadline without retry or refund', async t => {
  const result = await boundary(t, { delay: 1_000, drop: true });
  assert.equal(result.headers, undefined);
  assert.equal(result.outcome, 'timeout');
  assert.equal(result.returnedAt, HOSTED_DEADLINE_MS);
});
test('client cancellation ends waiting without a second request or refunded admission', async t => {
  assert.equal((await boundary(t, { delay: 1_000, cancelAt: 500 })).outcome, 'cancelled');
});
