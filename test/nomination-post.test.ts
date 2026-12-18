import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, MessageFlags, type Attachment, type Embed, type Message } from 'discord.js';
import {
  MAX_FILES_PER_MESSAGE,
  MAX_GALLERY_ITEMS,
  MAX_MEDIA_ATTACHMENT_BYTES,
  OTHER_TEXT_CAP,
  TEXT_BUDGET,
  VOTE_TEXT_ID,
  buildNominationPost,
  collectMedia,
  fitText,
  pointMediaAtUploads,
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
  assert.deepEqual(media.links, ['[image too large to re-post: see the original](https://discord.com/channels/1/2/3)']);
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

test('collectMedia marks spoiler audio as a spoiler file component', () => {
  const media = collectMedia(
    fakeMessage({ attachments: attachmentsOf(fakeAttachment({ name: 'a.ogg', contentType: 'audio/ogg', spoiler: true })) }),
    '',
    10
  );
  assert.equal(media.fileComponents[0]!.toJSON().spoiler, true);
});

test('collectMedia keeps at most maxAudio audio files', () => {
  const audio = (n: string) => fakeAttachment({ name: n, contentType: 'audio/ogg' });
  const media = collectMedia(fakeMessage({ attachments: attachmentsOf(audio('a.ogg'), audio('b.ogg'), audio('c.ogg')) }), '', 1, { files: 10 }, 1);
  assert.equal(media.fileComponents.length, 1);
  assert.equal(media.files.length, 1);
});

test('collectMedia counts images past the file budget as overflow and skips audio', () => {
  const budget = { files: 2 };
  const media = collectMedia(
    fakeMessage({
      attachments: attachmentsOf(
        image('a.png'),
        image('b.png'),
        image('c.png'),
        fakeAttachment({ name: 'v.ogg', contentType: 'audio/ogg' })
      ),
    }),
    '',
    10,
    budget
  );
  assert.equal(media.files.length, 2);
  assert.equal(media.overflow, 1);
  assert.equal(media.fileComponents.length, 0);
  assert.equal(budget.files, 0);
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

type Node = { type: number; id?: number; content?: string; custom_id?: string; components?: Node[]; accessory?: Node; items?: unknown[] };

function serialise(post: ReturnType<typeof buildNominationPost>): Node[] {
  return post.components.map((c) => c.toJSON() as Node);
}

function walk(nodes: Node[], visit: (n: Node) => void): void {
  for (const n of nodes) {
    visit(n);
    if (n.components) walk(n.components, visit);
    if (n.accessory) walk([n.accessory], visit);
  }
}

function texts(post: ReturnType<typeof buildNominationPost>): string[] {
  const out: string[] = [];
  walk(serialise(post), (n) => { if (n.type === 10 && n.content !== undefined) out.push(n.content); });
  return out;
}

function voteText(post: ReturnType<typeof buildNominationPost>): string | undefined {
  let found: string | undefined;
  walk(serialise(post), (n) => { if (n.id === VOTE_TEXT_ID) found = n.content; });
  return found;
}

function buttonIds(post: ReturnType<typeof buildNominationPost>): string[] {
  const out: string[] = [];
  walk(serialise(post), (n) => { if (n.type === 2 && n.custom_id) out.push(n.custom_id); });
  return out;
}

test('origin posts have the greeting, the message, vote counts and vote buttons', () => {
  const post = buildNominationPost({
    message: fakeMessage({ content: 'The Sheridan Megamix' }),
    greeting: 'A greeting',
    variant: 'origin',
    nominationId: 42,
    pingUserIds: ['7', '42', '7'],
  });

  assert.equal(post.flags, MessageFlags.IsComponentsV2);
  assert.equal(texts(post)[0], 'A greeting');
  assert.ok(texts(post).some((t) => t.includes('**Tester**') && t.includes('The Sheridan Megamix')));
  assert.equal(voteText(post), '🔥 1 · 💩 0 · [Jump to message](https://discord.com/channels/1/2/3)');
  assert.deepEqual(buttonIds(post), ['vote_up_42', 'vote_down_42']);
  assert.deepEqual(post.allowedMentions, { parse: [], users: ['7', '42'] });
});

test('origin posts need a nomination id', () => {
  assert.throws(() => buildNominationPost({ message: fakeMessage(), greeting: 'g', variant: 'origin' }));
});

test('crossposts show the jump link only, with no buttons', () => {
  const post = buildNominationPost({ message: fakeMessage(), greeting: 'g', variant: 'crosspost' });
  assert.equal(voteText(post), '[Jump to message](https://discord.com/channels/1/2/3)');
  assert.deepEqual(buttonIds(post), []);
});

test('reposts show the given vote counts, with no buttons, and ping nobody by default', () => {
  const post = buildNominationPost({
    message: fakeMessage(),
    greeting: 'g',
    variant: 'repost',
    voteCounts: { up_votes: 9, down_votes: 2 },
  });
  assert.ok(voteText(post)!.startsWith('🔥 9 · 💩 2'));
  assert.deepEqual(buttonIds(post), []);
  assert.deepEqual(post.allowedMentions, { parse: [], users: [] });
});

test('the reply and context messages appear before the nominated message', () => {
  const post = buildNominationPost({
    message: fakeMessage({ content: 'main' }),
    greeting: 'g',
    variant: 'repost',
    reference: fakeMessage({ content: 'the question', author: { id: '1', displayName: 'Asker', displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/1/x.png' } }),
    contextMessages: [fakeMessage({ content: 'line one\nline two' })],
  });
  const all = texts(post);
  const replyIndex = all.findIndex((t) => t.includes('Replying to **Asker**') && t.includes('> the question'));
  const contextIndex = all.findIndex((t) => t.includes('Context from') && t.includes('> line one\n> line two'));
  const mainIndex = all.findIndex((t) => t.endsWith('\nmain'));
  assert.ok(replyIndex > 0 && replyIndex < contextIndex && contextIndex < mainIndex, `order: ${replyIndex}, ${contextIndex}, ${mainIndex}`);
});

test('a gallery over the limit says how many more are in the original', () => {
  const list = Array.from({ length: 12 }, (_, i) => image(`p${i}.png`));
  const post = buildNominationPost({ message: fakeMessage({ attachments: attachmentsOf(...list) }), greeting: 'g', variant: 'repost' });
  assert.equal(post.files.length, 10);
  assert.ok(texts(post).some((t) => t.includes('+2 more') && t.includes('https://discord.com/channels/1/2/3')));
});

test('display names are escaped so they cannot break the bold header', () => {
  const post = buildNominationPost({
    message: fakeMessage({ author: { id: '1', displayName: 'a*b_c', displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/1/x.png' } }),
    greeting: 'g',
    variant: 'repost',
  });
  assert.ok(texts(post).some((t) => t.includes('**a\\*b\\_c**')));
});

test('all text stays within the V2 budget even for huge messages', () => {
  const post = buildNominationPost({
    message: fakeMessage({ content: 'm'.repeat(4000) }),
    greeting: 'g'.repeat(200),
    variant: 'origin',
    nominationId: 1,
    reference: fakeMessage({ content: 'r'.repeat(4000) }),
    contextMessages: [1, 2, 3].map(() => fakeMessage({ content: 'c'.repeat(4000) })),
  });
  const total = texts(post).reduce((n, t) => n + t.length, 0);
  assert.ok(total <= TEXT_BUDGET, `total text ${total} exceeds ${TEXT_BUDGET}`);
});

test('a post never uploads more than the file limit, and the nominated message goes first', () => {
  const ten = Array.from({ length: 10 }, (_, i) => image(`m${i}.png`));
  const post = buildNominationPost({
    message: fakeMessage({ attachments: attachmentsOf(...ten) }),
    greeting: 'g',
    variant: 'repost',
    reference: fakeMessage({ attachments: attachmentsOf(image('r.png')) }),
    contextMessages: [fakeMessage({ attachments: attachmentsOf(image('c.png')) })],
  });
  assert.equal(post.files.length, MAX_FILES_PER_MESSAGE);
  assert.ok(post.files.every((f) => /^\d+-m\d\.png$/.test(f.name!)), 'only main images are uploaded');
});

test('the worst case stays within Discord\'s 40-component and 10-file limits', () => {
  const audio = (n: string) => fakeAttachment({ name: n, contentType: 'audio/ogg' });
  const big = () => image('big.png', MAX_MEDIA_ATTACHMENT_BYTES + 1);
  const heavy = () =>
    fakeMessage({ attachments: attachmentsOf(image('a.png'), audio('v.ogg'), big()) });
  const list = Array.from({ length: 12 }, (_, i) => image(`p${i}.png`));
  const post = buildNominationPost({
    message: fakeMessage({ attachments: attachmentsOf(...list, audio('v.ogg'), big()) }),
    greeting: 'g',
    variant: 'origin',
    nominationId: 1,
    reference: heavy(),
    contextMessages: [heavy(), heavy(), heavy()],
  });
  let count = 0;
  walk(serialise(post), () => { count++; });
  assert.ok(count <= 40, `component count ${count}`);
  assert.ok(post.files.length <= MAX_FILES_PER_MESSAGE, `file count ${post.files.length}`);
});

test('several audio files on every message stay within the component and file limits', () => {
  const audios = () =>
    attachmentsOf(...['a', 'b', 'c'].map((n) => fakeAttachment({ name: `${n}.ogg`, contentType: 'audio/ogg' })));
  const post = buildNominationPost({
    message: fakeMessage({ attachments: audios() }),
    greeting: 'g',
    variant: 'origin',
    nominationId: 1,
    reference: fakeMessage({ attachments: audios() }),
    contextMessages: [1, 2, 3].map(() => fakeMessage({ attachments: audios() })),
  });
  let count = 0;
  walk(serialise(post), () => { count++; });
  assert.ok(count <= 40, `component count ${count}`);
  assert.ok(post.files.length <= MAX_FILES_PER_MESSAGE, `file count ${post.files.length}`);
});

test('a context message with several audio files yields one file component', () => {
  const post = buildNominationPost({
    message: fakeMessage(),
    greeting: 'g',
    variant: 'repost',
    contextMessages: [
      fakeMessage({ attachments: attachmentsOf(...['a', 'b', 'c'].map((n) => fakeAttachment({ name: `${n}.ogg`, contentType: 'audio/ogg' }))) }),
    ],
  });
  let files = 0;
  walk(serialise(post), (n) => { if (n.type === 13) files++; });
  assert.equal(files, 1);
});

const POST_CHANNEL = '811553142134931467';
const cdn = (channel: string, id: string, name: string) =>
  `https://cdn.discordapp.com/attachments/${channel}/${id}/${name}?ex=6b27059c&is=6b25b41c&hm=abc&`;

test('pointMediaAtUploads points the post\'s own uploads back at attachment:// and keeps them', () => {
  const input = [
    {
      type: 17,
      components: [
        {
          type: 9,
          components: [{ type: 10, content: 'body' }],
          accessory: { type: 11, media: { url: 'https://cdn.discordapp.com/avatars/1/a.webp', width: 128 } },
        },
        {
          type: 12,
          items: [
            { media: { url: cdn(POST_CHANNEL, '111', '0-sheridan-7.png'), width: 1672, proxy_url: 'p' }, spoiler: true },
            { media: { url: 'https://media.tenor.com/x.mp4' } },
          ],
        },
        { type: 13, file: { url: cdn(POST_CHANNEL, '222', '1-voice-message.ogg') }, spoiler: false },
      ],
    },
  ];
  const snapshot = structuredClone(input);

  const { components, attachments } = pointMediaAtUploads(input, POST_CHANNEL);

  assert.deepEqual(input, snapshot, 'input must not be mutated');
  assert.deepEqual(attachments, [
    { id: '111', filename: '0-sheridan-7.png' },
    { id: '222', filename: '1-voice-message.ogg' },
  ]);
  const container = components[0] as any;
  assert.deepEqual(container.components[1].items[0], { media: { url: 'attachment://0-sheridan-7.png' }, spoiler: true });
  assert.deepEqual(container.components[1].items[1], { media: { url: 'https://media.tenor.com/x.mp4' } }, 'external media untouched');
  assert.deepEqual(container.components[2].file, { url: 'attachment://1-voice-message.ogg' });
  assert.equal(container.components[0].accessory.media.url, 'https://cdn.discordapp.com/avatars/1/a.webp', 'avatars untouched');
});

test('pointMediaAtUploads leaves uploads from other channels alone (e.g. a link-preview image)', () => {
  const input = [{ type: 12, items: [{ media: { url: cdn('999', '333', 'elsewhere.png') } }] }];
  const { components, attachments } = pointMediaAtUploads(input, POST_CHANNEL);
  assert.deepEqual(attachments, []);
  assert.deepEqual(components, input);
});

test('pointMediaAtUploads decodes encoded filenames and lists each upload once', () => {
  const url = cdn(POST_CHANNEL, '444', '0-caf%C3%A9.png');
  const input = [{ type: 12, items: [{ media: { url } }, { media: { url } }] }];
  const { components, attachments } = pointMediaAtUploads(input, POST_CHANNEL);
  assert.deepEqual(attachments, [{ id: '444', filename: '0-café.png' }]);
  assert.equal((components[0] as any).items[0].media.url, 'attachment://0-café.png');
});
