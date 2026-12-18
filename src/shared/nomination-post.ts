import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Colors,
  ComponentType,
  ContainerBuilder,
  FileBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
  escapeMarkdown,
  type Message,
  type MessageMentionOptions,
} from 'discord.js';
import type { Votes } from '#voting';

/** Fixed component id of the vote-count text, so the vote updater can find it. */
export const VOTE_TEXT_ID = 100;
/** Discord's limit for one media gallery. */
export const MAX_GALLERY_ITEMS = 10;
/** Discord's limit on files in one message. */
export const MAX_FILES_PER_MESSAGE = 10;
/** Bots can't re-upload files beyond the non-boosted guild limit. */
export const MAX_MEDIA_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Discord caps the text of all text components in one V2 message. */
export const TEXT_BUDGET = 4000;
/** Reply and context text is cut to this before the budget is shared out. */
export const OTHER_TEXT_CAP = 1000;

/**
 * Cuts `text` to at most `max` UTF-16 code units (Discord counts JavaScript
 * `.length`), ending in `…`, without splitting a surrogate pair.
 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  let cut = text.slice(0, max - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * Fits the nominated message's text and the reply/context texts into
 * `budget` characters. Reply and context text is capped first; if that is not
 * enough, the main text keeps at least half the budget and the rest is shared
 * equally between the others.
 */
export function fitText(
  main: string,
  others: string[],
  budget: number
): { main: string; others: string[] } {
  let fitted = others.map((o) => truncate(o, OTHER_TEXT_CAP));
  const othersLength = fitted.reduce((n, o) => n + o.length, 0);
  if (main.length + othersLength <= budget) {
    return { main, others: fitted };
  }
  const fittedMain = truncate(main, Math.max(budget - othersLength, Math.floor(budget / 2)));
  const share = fitted.length > 0 ? Math.floor((budget - fittedMain.length) / fitted.length) : 0;
  fitted = fitted.map((o) => truncate(o, share));
  return { main: fittedMain, others: fitted };
}

/**
 * Upload name for a re-uploaded attachment. The index makes names unique
 * (pasted screenshots are all `image.png`), and characters Discord would
 * rewrite on upload are replaced so `attachment://` references still match.
 */
export function uniqueFilename(prefix: string, index: number, name: string | null | undefined): string {
  const safe = (name ?? '').replace(/[^\w.-]/g, '_') || 'file';
  return `${prefix}${index}-${safe}`;
}

/** The vote line: counts and the jump link, or only the link (crossposts). */
export function voteLineText(votes: Votes | null, link: string): string {
  const jump = `[Jump to message](${link})`;
  return votes ? `🔥 ${votes.up_votes} · 💩 ${votes.down_votes} · ${jump}` : jump;
}

/** The subset of a serialised component this module reads. */
export interface ComponentJson {
  type: number;
  id?: number;
  content?: string;
  components?: ComponentJson[];
}

/**
 * Returns a copy of a message's serialised components with the vote text
 * (`id === VOTE_TEXT_ID`) replaced by `text`. Everything else is copied as is.
 */
export function withVoteLine<T>(components: readonly T[], text: string): { components: T[]; found: boolean } {
  let found = false;
  const walk = (node: ComponentJson): ComponentJson => {
    if (node.type === ComponentType.TextDisplay && node.id === VOTE_TEXT_ID) {
      found = true;
      return { ...node, content: text };
    }
    if (Array.isArray(node.components)) {
      return { ...node, components: node.components.map(walk) };
    }
    return node;
  };
  const updated = components.map((c) => walk(c as unknown as ComponentJson) as unknown as T);
  return { components: updated, found };
}

/** A post's own upload, as listed in an edit's `attachments` to keep it. */
export interface KeptUpload {
  id: string;
  filename: string;
}

const UPLOAD_URL = /^https:\/\/cdn\.discordapp\.com\/attachments\/(\d+)\/(\d+)\/([^?]+)/;

/**
 * Prepares a fetched V2 post's serialised components for an edit. Fetched
 * media carry signed CDN links that expire; sent back as they are, Discord
 * stores them as outside links. This points every gallery item and file
 * component that is one of the post's own uploads (a CDN attachment in
 * `channelId`) back at `attachment://<filename>`, as when the post was sent,
 * and lists those uploads so the edit keeps them. Other media (avatars, Tenor,
 * uploads from other channels) are left alone.
 */
export function pointMediaAtUploads<T>(
  components: readonly T[],
  channelId: string
): { components: T[]; attachments: KeptUpload[] } {
  const kept = new Map<string, KeptUpload>();
  const asUpload = (value: unknown): { url: string } | null => {
    const url = (value as { url?: unknown } | null)?.url;
    const match = typeof url === 'string' ? UPLOAD_URL.exec(url) : null;
    if (!match || match[1] !== channelId) return null;
    const id = match[2]!;
    const filename = decodeURIComponent(match[3]!);
    kept.set(id, { id, filename });
    return { url: `attachment://${filename}` };
  };
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      out[key] = ((key === 'media' || key === 'file') && asUpload(value)) || walk(value);
    }
    return out;
  };
  return { components: components.map((c) => walk(c) as T), attachments: [...kept.values()] };
}

export interface CollectedMedia {
  /** Images and videos, in message order, for one media gallery. */
  galleryItems: MediaGalleryItemBuilder[];
  /** Audio, shown as file components. */
  fileComponents: FileBuilder[];
  /** Re-uploads backing the `attachment://` references above. */
  files: AttachmentBuilder[];
  /** Markdown links for files too big to re-upload. */
  links: string[];
  /** Images and videos left out because the gallery was full. */
  overflow: number;
}

/**
 * Collects a message's images, videos and audio. Attachments are re-uploaded
 * (Discord's attachment links expire), up to `maxGalleryItems` images and
 * videos. Every upload spends from `budget`, which callers share across the
 * messages of one post (Discord allows `MAX_FILES_PER_MESSAGE` files): once it
 * is spent, images and videos count as overflow and audio is skipped. At most
 * `maxAudio` audio files are kept. Tenor GIFs and link-preview images are added
 * to the gallery by URL and don't use the budget. Other attachment types are
 * ignored.
 */
export function collectMedia(
  message: Message,
  prefix: string,
  maxGalleryItems: number,
  budget: { files: number } = { files: MAX_FILES_PER_MESSAGE },
  maxAudio: number = Infinity
): CollectedMedia {
  const out: CollectedMedia = { galleryItems: [], fileComponents: [], files: [], links: [], overflow: 0 };
  let index = 0;

  for (const attachment of message.attachments.values()) {
    const type = attachment.contentType ?? '';
    const kind = type.startsWith('image/') ? 'image'
      : type.startsWith('video/') ? 'video'
      : type.startsWith('audio/') ? 'audio'
      : null;
    if (!kind) continue;

    const visual = kind !== 'audio';
    if (visual && out.galleryItems.length >= maxGalleryItems) {
      out.overflow++;
      continue;
    }
    if (!visual && out.fileComponents.length >= maxAudio) continue;
    if (attachment.size > MAX_MEDIA_ATTACHMENT_BYTES) {
      // Attachment URLs expire, so link the original message instead.
      out.links.push(`[${kind} too large to re-post: see the original](${message.url})`);
      continue;
    }
    if (budget.files <= 0) {
      if (visual) out.overflow++;
      continue;
    }
    budget.files--;

    const filename = uniqueFilename(prefix, index++, attachment.name);
    out.files.push(new AttachmentBuilder(attachment.url).setName(filename));
    const ref = `attachment://${filename}`;
    if (visual) {
      const item = new MediaGalleryItemBuilder().setURL(ref);
      if (attachment.spoiler) item.setSpoiler(true);
      out.galleryItems.push(item);
    } else {
      const file = new FileBuilder().setURL(ref);
      if (attachment.spoiler) file.setSpoiler(true);
      out.fileComponents.push(file);
    }
  }

  // Link previews: the URL itself is already in the message text, so only
  // media worth showing inline is added.
  for (const embed of message.embeds) {
    const url = embed.data.type === 'gifv' ? embed.data.video?.url : embed.data.image?.url;
    if (!url) continue;
    if (out.galleryItems.length >= maxGalleryItems) {
      out.overflow++;
      continue;
    }
    out.galleryItems.push(new MediaGalleryItemBuilder().setURL(url));
  }

  return out;
}

/** Headroom so small counting differences never push a post over TEXT_BUDGET. */
const TEXT_MARGIN = 100;

export type PostVariant = 'origin' | 'crosspost' | 'repost';

export interface NominationPostInput {
  message: Message;
  greeting: string;
  /** origin: votes + buttons; crosspost: link only; repost: votes, no buttons. */
  variant: PostVariant;
  /** Required for 'origin': the vote buttons' custom IDs carry it. */
  nominationId?: number;
  /** Defaults to the nominator's own vote (1 up, 0 down). Ignored for crossposts. */
  voteCounts?: Votes;
  reference?: Message | null;
  contextMessages?: Message[];
  /** The only users the post may notify. Quoted text never pings. */
  pingUserIds?: string[];
}

export interface NominationPost {
  components: (TextDisplayBuilder | ContainerBuilder)[];
  files: AttachmentBuilder[];
  flags: MessageFlags.IsComponentsV2;
  allowedMentions: MessageMentionOptions;
}

/** The replied-to message, or null (not a reply, or it was deleted). */
export async function fetchReplyTarget(message: Message): Promise<Message | null> {
  if (!message.reference?.messageId) return null;
  return message.fetchReference().catch(() => null);
}

export function voteButtonsRow(nominationId: number): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`vote_up_${nominationId}`).setLabel('🔥').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`vote_down_${nominationId}`).setLabel('💩').setStyle(ButtonStyle.Danger)
  );
}

const quote = (text: string): string => text.split('\n').map((line) => `> ${line}`).join('\n');
const nameOf = (message: Message): string => escapeMarkdown(message.author.displayName);

interface Block {
  message: Message;
  header: string;
  body: string;
  media: CollectedMedia;
}

function linkText(media: CollectedMedia): string {
  return media.links.map((l) => `-# ${l}`).join('\n');
}

function addBlock(container: ContainerBuilder, block: Block): void {
  container.addSectionComponents(
    new SectionBuilder()
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(block.body ? `${block.header}\n${block.body}` : block.header)
      )
      .setThumbnailAccessory(new ThumbnailBuilder().setURL(block.message.author.displayAvatarURL()))
  );
  if (block.media.galleryItems.length > 0) {
    container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(block.media.galleryItems));
  }
  if (block.media.fileComponents.length > 0) {
    container.addFileComponents(block.media.fileComponents);
  }
  if (block.media.links.length > 0) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(linkText(block.media)));
  }
}

/**
 * Builds a nomination post as a Components V2 message: the greeting, then a
 * gold container with any reply and context messages, the nominated message
 * with a gallery of its media, and the vote line (plus buttons on origin
 * posts). Pass the result straight to `channel.send`.
 */
export function buildNominationPost(input: NominationPostInput): NominationPost {
  const { message, greeting, variant } = input;
  if (variant === 'origin' && input.nominationId === undefined) {
    throw new Error('Origin nomination posts need a nominationId for the vote buttons.');
  }

  // Main media first, so it gets the plainest upload names.
  const budget = { files: MAX_FILES_PER_MESSAGE };
  const mainMedia = collectMedia(message, '', MAX_GALLERY_ITEMS, budget);
  const otherSources = [
    ...(input.reference
      ? [{ message: input.reference, header: `-# ↩️ Replying to **${nameOf(input.reference)}**`, prefix: 'ref-' }]
      : []),
    ...(input.contextMessages ?? []).map((m, i) => ({
      message: m,
      header: `-# 💬 Context from **${nameOf(m)}**`,
      prefix: `ctx-${i}-`,
    })),
  ];
  const otherMedia = otherSources.map((s) => collectMedia(s.message, s.prefix, 1, budget, 1));

  const mainHeader = `**${nameOf(message)}** · <t:${Math.floor(message.createdTimestamp / 1000)}:f>`;
  const votes = variant === 'crosspost' ? null : (input.voteCounts ?? { up_votes: 1, down_votes: 0 });
  const voteLine = voteLineText(votes, message.url);
  const overflowLine =
    mainMedia.overflow > 0 ? `-# +${mainMedia.overflow} more in the [original message](${message.url})` : '';

  // Everything except the message bodies counts against the budget first.
  const fixed = [
    greeting,
    mainHeader,
    voteLine,
    overflowLine,
    linkText(mainMedia),
    ...otherSources.map((s) => s.header),
    ...otherMedia.map(linkText),
  ];
  const fixedLength = fixed.reduce((n, t) => n + t.length + 1, 0);
  const fitted = fitText(
    message.content,
    otherSources.map((s) => (s.message.content ? quote(s.message.content) : '')),
    TEXT_BUDGET - fixedLength - TEXT_MARGIN
  );

  const container = new ContainerBuilder().setAccentColor(Colors.Gold);
  otherSources.forEach((s, i) => {
    addBlock(container, { message: s.message, header: s.header, body: fitted.others[i] ?? '', media: otherMedia[i]! });
  });
  if (otherSources.length > 0) {
    container.addSeparatorComponents(new SeparatorBuilder());
  }
  addBlock(container, { message, header: mainHeader, body: fitted.main, media: mainMedia });
  if (overflowLine) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(overflowLine));
  }
  container
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(voteLine).setId(VOTE_TEXT_ID));
  if (variant === 'origin') {
    container.addActionRowComponents(voteButtonsRow(input.nominationId!));
  }

  return {
    components: [new TextDisplayBuilder().setContent(greeting), container],
    files: [...mainMedia.files, ...otherMedia.flatMap((m) => m.files)],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [], users: [...new Set(input.pingUserIds ?? [])] },
  };
}
