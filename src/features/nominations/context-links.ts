// Imported by relative path rather than `#shared`: the alias resolves to
// compiled `dist/` at runtime, which the test runner doesn't build, and
// `#shared` would also pull in discord.js-dependent helpers. Same reason
// `backfill.ts` does this.
import { parseMessageLink, type MessageRef } from '../../shared/message-link.js';

export interface ContextLinkParseOptions {
  /** Guild the nomination belongs to; links from other guilds are rejected. */
  guildId: string;
  /** ID of the message being nominated; context must be strictly older. */
  nominatedMessageId: string;
  /** Maximum number of distinct context links (MAX_CONTEXT_SELECTIONS). */
  max: number;
}

export interface ContextLinkParseResult {
  /** Valid, deduplicated refs, oldest-first. */
  refs: MessageRef[];
  /** One human-readable line per problem. Callers must treat any error as a rejection. */
  errors: string[];
}

const TOKEN_DISPLAY_MAX = 80;

function display(token: string): string {
  const chars = Array.from(token);
  return chars.length <= TOKEN_DISPLAY_MAX ? token : `${chars.slice(0, TOKEN_DISPLAY_MAX - 1).join('')}…`;
}

/**
 * Parses free text pasted into the "Add by link…" modal into message refs.
 * Pure: no Discord I/O. The handler fetches and permission-checks the refs.
 */
export function parseContextLinkInput(
  text: string,
  { guildId, nominatedMessageId, max }: ContextLinkParseOptions
): ContextLinkParseResult {
  const errors: string[] = [];
  const byMessageId = new Map<string, MessageRef>();
  const nominated = BigInt(nominatedMessageId);

  for (const raw of text.split(/[\s,]+/).filter(Boolean)) {
    // Discord users wrap links in <…> to suppress previews.
    const token = raw.replace(/^<(.+)>$/, '$1');
    const ref = parseMessageLink(token);

    if (!ref) {
      errors.push(`${display(token)}: isn't a Discord message link`);
    } else if (ref.guildId !== guildId) {
      errors.push(`${display(token)}: links must be from this server`);
    } else {
      // Normalise via BigInt so leading zeros can't bypass the checks below.
      const id = BigInt(ref.messageId);
      if (id === nominated) {
        errors.push(`${display(token)}: that's the message being nominated`);
      } else if (id > nominated) {
        // Snowflake IDs start with their creation timestamp, so numeric order is time order.
        errors.push(`${display(token)}: context must come before the nominated message`);
      } else {
        byMessageId.set(id.toString(), { ...ref, messageId: id.toString() });
      }
    }
  }

  if (byMessageId.size === 0 && errors.length === 0) {
    errors.push('Paste at least one message link.');
  }
  if (byMessageId.size > max) {
    errors.unshift(`You can add up to ${max} context messages.`);
  }

  const refs = [...byMessageId.values()].sort((a, b) => {
    const diff = BigInt(a.messageId) - BigInt(b.messageId);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  });

  return { refs, errors };
}
