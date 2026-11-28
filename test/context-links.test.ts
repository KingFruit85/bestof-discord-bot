import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseContextLinkInput } from '../src/features/nominations/context-links.js';

const GUILD = '100';
const NOMINATED = '5000';
const opts = { guildId: GUILD, nominatedMessageId: NOMINATED, max: 3 };
const link = (messageId: string, { guild = GUILD, channel = '200', host = 'discord.com' } = {}) =>
  `https://${host}/channels/${guild}/${channel}/${messageId}`;
const ids = (text: string) => parseContextLinkInput(text, opts).refs.map((r) => r.messageId);

test('parses a single valid link', () => {
  assert.deepEqual(parseContextLinkInput(link('4000'), opts), {
    refs: [{ guildId: GUILD, channelId: '200', messageId: '4000' }],
    errors: [],
  });
});

test('splits on newlines, spaces and commas', () => {
  assert.deepEqual(ids(`${link('1')}\n${link('2')}, ${link('3')}  `), ['1', '2', '3']);
});

test('strips <…> wrappers and accepts canary/ptb hosts', () => {
  assert.deepEqual(ids(`<${link('1')}> ${link('2', { host: 'canary.discord.com' })} ${link('3', { host: 'ptb.discord.com' })}`), ['1', '2', '3']);
});

test('keeps links from other channels in the same server', () => {
  const { refs } = parseContextLinkInput(link('4000', { channel: '999' }), opts);
  assert.equal(refs[0]?.channelId, '999');
});

test('sorts oldest-first numerically, not as strings', () => {
  assert.deepEqual(ids(`${link('1000')} ${link('999')} ${link('4500')}`), ['999', '1000', '4500']);
});

test('collapses duplicates silently', () => {
  assert.deepEqual(parseContextLinkInput(`${link('4000')}\n${link('4000')}`, opts), {
    refs: [{ guildId: GUILD, channelId: '200', messageId: '4000' }],
    errors: [],
  });
});

test('rejects text that is not a message link', () => {
  const { errors } = parseContextLinkInput('hello', opts);
  assert.deepEqual(errors, ["hello: isn't a Discord message link"]);
});

test('rejects links from another server', () => {
  const { refs, errors } = parseContextLinkInput(link('4000', { guild: '101' }), opts);
  assert.deepEqual(refs, []);
  assert.match(errors[0]!, /must be from this server/);
});

test('rejects the nominated message itself', () => {
  assert.match(parseContextLinkInput(link(NOMINATED), opts).errors[0]!, /message being nominated/);
});

test('rejects messages newer than the nominated one', () => {
  assert.match(parseContextLinkInput(link('5001'), opts).errors[0]!, /must come before/);
});

test('rejects more than max distinct links', () => {
  const { errors } = parseContextLinkInput([1, 2, 3, 4].map((n) => link(String(n))).join('\n'), opts);
  assert.deepEqual(errors, ['You can add up to 3 context messages.']);
});

test('reports every bad token, not just the first', () => {
  const { refs, errors } = parseContextLinkInput(`nope ${link('4000')} ${link('6000')}`, opts);
  assert.equal(errors.length, 2);
  assert.deepEqual(refs.map((r) => r.messageId), ['4000']);
});

test('requires at least one link', () => {
  assert.deepEqual(parseContextLinkInput('  \n ', opts).errors, ['Paste at least one message link.']);
});

test('truncates very long junk in error messages', () => {
  const [error] = parseContextLinkInput('x'.repeat(500), opts).errors;
  assert.equal(error, `${'x'.repeat(79)}…: isn't a Discord message link`);
});

test('accepts exactly max distinct links', () => {
  const { refs, errors } = parseContextLinkInput([1, 2, 3].map((n) => link(String(n))).join('\n'), opts);
  assert.deepEqual(errors, []);
  assert.equal(refs.length, 3);
});

test('duplicates do not count toward max', () => {
  const { refs, errors } = parseContextLinkInput([1, 2, 3, 3].map((n) => link(String(n))).join('\n'), opts);
  assert.deepEqual(errors, []);
  assert.deepEqual(refs.map((r) => r.messageId), ['1', '2', '3']);
});

test('normalises leading zeros', () => {
  const { refs, errors } = parseContextLinkInput(link('0' + NOMINATED), opts);
  assert.deepEqual(refs, []);
  assert.match(errors[0]!, /message being nominated/);
  const dup = parseContextLinkInput(`${link('04000')} ${link('4000')}`, opts);
  assert.deepEqual(dup.errors, []);
  assert.deepEqual(dup.refs.map((r) => r.messageId), ['4000']);
});

test('does not split surrogate pairs when truncating', () => {
  const [error] = parseContextLinkInput('😀'.repeat(100), opts).errors;
  const display = error!.split(': ')[0]!;
  assert.ok(display.endsWith('…'));
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(error!));
});

test('puts the too-many-links error first', () => {
  const { errors } = parseContextLinkInput(`nope ${link('1')} ${link('2')} ${link('3')} ${link('4')}`, opts);
  assert.equal(errors[0], 'You can add up to 3 context messages.');
  assert.equal(errors.length, 2);
});
