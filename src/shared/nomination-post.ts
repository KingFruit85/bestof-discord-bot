import type { Votes } from '#voting';

/** Fixed component id of the vote-count text, so the vote updater can find it. */
export const VOTE_TEXT_ID = 100;
/** Discord's limit for one media gallery. */
export const MAX_GALLERY_ITEMS = 10;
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
    if (node.type === 10 && node.id === VOTE_TEXT_ID) {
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
