import test from 'node:test';
import assert from 'node:assert/strict';
import { freeCatalog } from '../src/catalog.mjs';

const cases = [
  {
    "label": "minimum-inclusive",
    "context": 8192,
    "minContext": 8192,
    "output": 1,
    "expected": true
  },
  {
    "label": "one-token-short",
    "context": 16383,
    "minContext": 16384,
    "output": 1024,
    "expected": false
  },
  {
    "label": "zero-output",
    "context": 32768,
    "minContext": 16384,
    "output": 0,
    "expected": false
  },
  {
    "label": "above-minimum",
    "context": 24576,
    "minContext": 8192,
    "output": 4096,
    "expected": true
  }
];
for (const { label, context, minContext, output, expected } of cases) {
  test('catalog boundary: ' + label, () => {
    const item = {
      name: 'Example', status: 'stable', cost: { input: 0, output: 0 },
      tool_call: true, modalities: { input: ['text'] }, limit: { context, output }
    };
    const rows = freeCatalog({ opencode: { models: { item } } }, { minContext });
    assert.deepEqual(rows.map(row => row.id), expected ? ['opencode/item'] : []);
  });
}
