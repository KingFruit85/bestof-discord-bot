import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHeaderText, chunkLines, formatLinkLine } from '../src/features/scheduling/recap.js';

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

const LINK = 'https://discord.com/channels/1/2/3';

test('formatLinkLine credits the author and shows the score', () => {
  assert.equal(
    formatLinkLine({ message_link: LINK, nominator: '111', author_id: '222', score: 3 }),
    `- 🏆 3 · <@222> · [Jump to message](${LINK})`
  );
});

test('formatLinkLine falls back to the nominator when the author is unknown', () => {
  assert.equal(
    formatLinkLine({ message_link: LINK, nominator: '111', author_id: null, score: 0 }),
    `- 🏆 0 · <@111> · [Jump to message](${LINK})`
  );
});

test('formatLinkLine shows a negative score as-is', () => {
  assert.equal(
    formatLinkLine({ message_link: LINK, nominator: '111', author_id: '222', score: -2 }),
    `- 🏆 -2 · <@222> · [Jump to message](${LINK})`
  );
});

test('buildHeaderText introduces the top posts and ends with the Sam line', () => {
  assert.equal(
    buildHeaderText('Hello! 🎉', 'November 2026', 23, 5),
    [
      'Hello! 🎉',
      '## 🏆 The best of November 2026',
      '23 nominations this month. Here are the top 5:',
      '(Happy Sam?)',
    ].join('\n')
  );
});

test('buildHeaderText says "Here they are" when every nomination is shown', () => {
  assert.equal(
    buildHeaderText('Hi', 'March 2027', 3, 3),
    ['Hi', '## 🏆 The best of March 2027', '3 nominations this month. Here they are:', '(Happy Sam?)'].join('\n')
  );
});

test('buildHeaderText uses the singular for one nomination', () => {
  assert.match(buildHeaderText('Hi', 'March 2027', 1, 1), /^1 nomination this month\. Here they are:$/m);
});
