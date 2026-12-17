import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LINK_LIST_CHUNK_CHARS,
  RECAP_TOP_COUNT,
  buildHeaderText,
  chunkLines,
  formatLinkLine,
  selectTopPostable,
} from '../src/features/scheduling/recap.js';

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

interface FakeRanked {
  id: number;
  message_link: string;
}

function ranked(...ids: number[]): FakeRanked[] {
  return ids.map((id) => ({ id, message_link: `https://discord.com/channels/1/2/${id}` }));
}

/** fetchMessage fake: throws (message deleted) for the given ids, records every call. */
function fakeFetch(deadIds: number[] = []) {
  const calls: string[] = [];
  const fetchMessage = async (link: string) => {
    calls.push(link);
    const id = Number(link.split('/').pop());
    if (deadIds.includes(id)) throw new Error('Unknown Message');
    return { id };
  };
  return { fetchMessage, calls };
}

const ids = (items: { id: number }[]) => items.map((item) => item.id);

test('selectTopPostable takes the first `count` in rank order and leaves the rest', async () => {
  const { fetchMessage, calls } = fakeFetch();
  const { top, rest } = await selectTopPostable(ranked(1, 2, 3, 4, 5, 6, 7), fetchMessage, 5);

  assert.deepEqual(ids(top.map((t) => t.nomination)), [1, 2, 3, 4, 5]);
  assert.deepEqual(top.map((t) => t.message), [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
  assert.deepEqual(ids(rest), [6, 7]);
  assert.equal(calls.length, 5, 'the link list is not fetched');
});

test('selectTopPostable fills a deleted top message from the next-ranked nomination', async () => {
  const { fetchMessage } = fakeFetch([2]);
  const { top, rest } = await selectTopPostable(ranked(1, 2, 3, 4, 5, 6, 7), fetchMessage, 5);

  assert.deepEqual(ids(top.map((t) => t.nomination)), [1, 3, 4, 5, 6]);
  assert.deepEqual(ids(rest), [7], 'the deleted nomination is not listed');
});

test('selectTopPostable returns everything as top when there are fewer than `count`', async () => {
  const { fetchMessage } = fakeFetch();
  const { top, rest } = await selectTopPostable(ranked(1, 2, 3), fetchMessage, 5);

  assert.deepEqual(ids(top.map((t) => t.nomination)), [1, 2, 3]);
  assert.deepEqual(rest, []);
});

test('selectTopPostable returns nothing when every message is gone', async () => {
  const { fetchMessage } = fakeFetch([1, 2]);
  const { top, rest } = await selectTopPostable(ranked(1, 2), fetchMessage, 5);

  assert.deepEqual(top, []);
  assert.deepEqual(rest, []);
});

test('selectTopPostable defaults to RECAP_TOP_COUNT', async () => {
  const { fetchMessage } = fakeFetch();
  const { top } = await selectTopPostable(ranked(1, 2, 3, 4, 5, 6, 7), fetchMessage);

  assert.equal(top.length, RECAP_TOP_COUNT);
});

test('worst-case link list messages stay within the 4000-character Components V2 limit', () => {
  const id = '9'.repeat(20);
  const lines = Array.from({ length: 100 }, () =>
    formatLinkLine({
      message_link: `https://ptb.discord.com/channels/${id}/${id}/${id}`,
      nominator: id,
      author_id: id,
      score: -999,
    })
  );
  const chunks = chunkLines(lines, LINK_LIST_CHUNK_CHARS);
  const messages = chunks.map((chunk, i) =>
    i === 0 ? `### Also nominated in September 2026\n${chunk}` : chunk
  );

  assert.ok(messages.length > 1);
  for (const message of messages) {
    assert.ok(message.length <= 4000, `message of ${message.length} characters`);
  }
});
