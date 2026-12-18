import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OTHER_TEXT_CAP,
  VOTE_TEXT_ID,
  fitText,
  truncate,
  uniqueFilename,
  voteLineText,
  withVoteLine,
} from '../src/shared/nomination-post.js';

test('truncate leaves short text alone and marks cuts with an ellipsis', () => {
  assert.equal(truncate('hello', 10), 'hello');
  assert.equal(truncate('hello world', 6), 'hello…');
  assert.equal(truncate('hello', 0), '');
});

test('truncate never splits a surrogate pair', () => {
  // '😀' is two UTF-16 code units; a cut after 'a' + half an emoji must drop the half.
  const out = truncate('a😀😀', 3);
  assert.equal(out, 'a…');
  assert.ok(out.length <= 3);
});

test('fitText returns everything unchanged when it fits', () => {
  const out = fitText('main', ['one', 'two'], 100);
  assert.deepEqual(out, { main: 'main', others: ['one', 'two'] });
});

test('fitText caps reply and context text even when the total fits', () => {
  const long = 'x'.repeat(OTHER_TEXT_CAP + 50);
  const out = fitText('main', [long], 10_000);
  assert.equal(out.others[0]!.length, OTHER_TEXT_CAP);
  assert.equal(out.main, 'main');
});

test('fitText keeps the total within budget and favours the main text', () => {
  const out = fitText('m'.repeat(3000), ['a'.repeat(900), 'b'.repeat(900)], 2000);
  const total = out.main.length + out.others.reduce((n, o) => n + o.length, 0);
  assert.ok(total <= 2000, `total ${total} exceeds budget`);
  assert.ok(out.main.length >= 1000, 'main text should get at least half the budget');
});

test('uniqueFilename prefixes an index and makes the name safe for attachment://', () => {
  assert.equal(uniqueFilename('', 0, 'image.png'), '0-image.png');
  assert.equal(uniqueFilename('ctx-1-', 2, 'my pic (1).png'), 'ctx-1-2-my_pic__1_.png');
  assert.equal(uniqueFilename('', 3, null), '3-file');
});

test('voteLineText shows counts and the jump link, or only the link', () => {
  assert.equal(
    voteLineText({ up_votes: 3, down_votes: 1 }, 'https://discord.com/channels/1/2/3'),
    '🔥 3 · 💩 1 · [Jump to message](https://discord.com/channels/1/2/3)'
  );
  assert.equal(voteLineText(null, 'L'), '[Jump to message](L)');
});

test('withVoteLine replaces only the vote text, at any depth, without mutating its input', () => {
  const input = [
    { type: 10, content: 'greeting' },
    {
      type: 17,
      components: [
        { type: 9, components: [{ type: 10, content: 'body' }], accessory: { type: 11, media: { url: 'a' } } },
        { type: 12, items: [{ media: { url: 'attachment://0-a.png' } }] },
        { type: 10, id: VOTE_TEXT_ID, content: 'old' },
      ],
    },
  ];
  const snapshot = structuredClone(input);

  const { components, found } = withVoteLine(input, 'new');

  assert.equal(found, true);
  assert.deepEqual(input, snapshot, 'input must not be mutated');
  const container = components[1] as { components: { id?: number; content?: string }[] };
  assert.equal(container.components[2]!.content, 'new');
  assert.deepEqual(container.components.slice(0, 2), snapshot[1]!.components!.slice(0, 2));
});

test('withVoteLine reports when no vote text exists', () => {
  const { found } = withVoteLine([{ type: 10, content: 'x' }], 'new');
  assert.equal(found, false);
});
