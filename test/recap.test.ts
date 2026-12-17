import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkLines } from '../src/features/scheduling/recap.js';

test('chunkLines returns no chunks for no lines', () => {
  assert.deepEqual(chunkLines([], 10), []);
});

test('chunkLines keeps lines together while the joined length fits', () => {
  // 'aaa\nbbb' is exactly 7 characters, so it fits a limit of 7.
  assert.deepEqual(chunkLines(['aaa', 'bbb', 'ccc'], 7), ['aaa\nbbb', 'ccc']);
});

test('chunkLines starts a new chunk when the next line would overflow', () => {
  assert.deepEqual(chunkLines(['aaa', 'bbb', 'ccc'], 6), ['aaa', 'bbb', 'ccc']);
});

test('chunkLines gives an oversized line a chunk of its own and never splits it', () => {
  assert.deepEqual(chunkLines(['a', 'bbbbbbbbbb', 'c'], 5), ['a', 'bbbbbbbbbb', 'c']);
});
