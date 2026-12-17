import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchCatalog, CATALOG_URL } from '../src/catalog.mjs';

test('fetchCatalog requests the fixed catalog URL with an un-aborted AbortSignal, redirect error and JSON Accept header', async () => {
  let seenUrl;
  let seenOptions;
  const payload = { opencode: { models: {} } };
  const result = await fetchCatalog(async (url, options) => {
    seenUrl = url;
    seenOptions = options;
    return { ok: true, json: async () => payload };
  });
  assert.equal(seenUrl, CATALOG_URL);
  assert.ok(seenOptions.signal instanceof AbortSignal);
  assert.equal(seenOptions.signal.aborted, false);
  assert.equal(seenOptions.redirect, 'error');
  assert.deepEqual(seenOptions.headers, { accept: 'application/json' });
  assert.equal(result, payload);
});

test('fetchCatalog rejects HTTP 429 with the exact message and never calls the JSON parser', async () => {
  let parserCalled = false;
  await assert.rejects(
    fetchCatalog(async () => ({
      ok: false,
      status: 429,
      json: async () => {
        parserCalled = true;
        return {};
      }
    })),
    error => {
      assert.equal(error.message, 'Model catalog HTTP 429');
      return true;
    }
  );
  assert.equal(parserCalled, false);
});

test('fetchCatalog propagates a thrown network error unchanged by identity', async () => {
  const networkError = new Error('network unavailable');
  await assert.rejects(
    fetchCatalog(async () => {
      throw networkError;
    }),
    error => error === networkError
  );
});

test('fetchCatalog propagates the same SyntaxError when a successful response JSON parser rejects', async () => {
  const parseError = new SyntaxError('invalid JSON');
  await assert.rejects(
    fetchCatalog(async () => ({
      ok: true,
      json: async () => {
        throw parseError;
      }
    })),
    error => error === parseError
  );
});
