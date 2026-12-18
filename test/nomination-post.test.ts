import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, type Attachment, type Embed, type Message } from 'discord.js';
import {
  MAX_GALLERY_ITEMS,
  MAX_MEDIA_ATTACHMENT_BYTES,
  OTHER_TEXT_CAP,
  VOTE_TEXT_ID,
  collectMedia,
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

function fakeAttachment(overrides: Partial<Attachment>): Attachment {
  return {
    name: 'file',
    url: 'https://cdn.discordapp.com/attachments/1/2/file',
    contentType: 'application/octet-stream',
    size: 1024,
    spoiler: false,
    ...overrides,
  } as Attachment;
}

function attachmentsOf(...list: Attachment[]): Collection<string, Attachment> {
  const c = new Collection<string, Attachment>();
  list.forEach((a, i) => c.set(String(i), a));
  return c;
}

function fakeMessage(overrides: Partial<Record<keyof Message, unknown>> = {}): Message {
  return {
    id: '3',
    reference: null,
    content: 'hello world',
    createdTimestamp: 1700000000000,
    url: 'https://discord.com/channels/1/2/3',
    author: {
      id: '42',
      displayName: 'Tester',
      displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/1/a.png',
    },
    attachments: new Collection<string, Attachment>(),
    embeds: [] as Embed[],
    ...overrides,
  } as unknown as Message;
}

const image = (name: string, size = 1024) =>
  fakeAttachment({ name, contentType: 'image/png', size, url: `https://cdn.discordapp.com/attachments/1/2/${name}` });

test('collectMedia puts every image in the gallery, each with its own upload', () => {
  const names = ['s7.png', 's6.png', 's5.png', 's4.png', 's3.png', 's2.png', 's1.png'];
  const media = collectMedia(fakeMessage({ attachments: attachmentsOf(...names.map((n) => image(n))) }), '', MAX_GALLERY_ITEMS);

  assert.equal(media.galleryItems.length, 7);
  assert.equal(media.files.length, 7);
  assert.equal(media.overflow, 0);
  const refs = media.galleryItems.map((i) => i.toJSON().media.url);
  assert.deepEqual(refs, media.files.map((f) => `attachment://${f.name}`), 'gallery order follows the message');
});

test('collectMedia stops at the gallery limit and counts the rest', () => {
  const list = Array.from({ length: 12 }, (_, i) => image(`p${i}.png`));
  const media = collectMedia(fakeMessage({ attachments: attachmentsOf(...list) }), '', MAX_GALLERY_ITEMS);

  assert.equal(media.galleryItems.length, 10);
  assert.equal(media.files.length, 10);
  assert.equal(media.overflow, 2);
});

test('collectMedia gives duplicate filenames unique upload names', () => {
  const media = collectMedia(fakeMessage({ attachments: attachmentsOf(image('image.png'), image('image.png')) }), '', 10);
  const names = media.files.map((f) => f.name);
  assert.equal(new Set(names).size, 2);
});

test('collectMedia links oversized files instead of uploading them', () => {
  const big = image('huge.png', MAX_MEDIA_ATTACHMENT_BYTES + 1);
  const media = collectMedia(fakeMessage({ attachments: attachmentsOf(big) }), '', 10);

  assert.equal(media.files.length, 0);
  assert.equal(media.galleryItems.length, 0);
  assert.deepEqual(media.links, [`[image](${big.url})`]);
});

test('collectMedia puts videos in the gallery and audio in a file component', () => {
  const media = collectMedia(
    fakeMessage({
      attachments: attachmentsOf(
        fakeAttachment({ name: 'clip.mp4', contentType: 'video/mp4' }),
        fakeAttachment({ name: 'voice-message.ogg', contentType: 'audio/ogg' }),
        fakeAttachment({ name: 'doc.pdf', contentType: 'application/pdf' })
      ),
    }),
    '',
    10
  );

  assert.equal(media.galleryItems.length, 1);
  assert.equal(media.fileComponents.length, 1);
  assert.equal(media.files.length, 2, 'the pdf is ignored, as before');
  assert.equal(media.fileComponents[0]!.toJSON().file.url, `attachment://${media.files[1]!.name}`);
});

test('collectMedia marks spoiler attachments as spoilers in the gallery', () => {
  const media = collectMedia(fakeMessage({ attachments: attachmentsOf({ ...image('a.png'), spoiler: true } as Attachment) }), '', 10);
  assert.equal(media.galleryItems[0]!.toJSON().spoiler, true);
});

test('collectMedia adds Tenor GIFs and link-preview images to the gallery by URL', () => {
  const media = collectMedia(
    fakeMessage({
      embeds: [
        { data: { type: 'gifv', url: 'https://tenor.com/x', video: { url: 'https://media.tenor.com/x.mp4' } } },
        { data: { type: 'rich', image: { url: 'https://example.com/pic.png' } } },
      ] as unknown as Embed[],
    }),
    '',
    10
  );

  assert.deepEqual(
    media.galleryItems.map((i) => i.toJSON().media.url),
    ['https://media.tenor.com/x.mp4', 'https://example.com/pic.png']
  );
  assert.equal(media.files.length, 0);
});
