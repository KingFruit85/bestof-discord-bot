/**
 * Pure logic for the monthly recap. Discord I/O is injected (see
 * selectTopPostable) so this module is unit-testable without a client.
 */

/** How many nominations get a full post at the top of the recap. */
export const RECAP_TOP_COUNT = 5;

/**
 * Character budget for one link-list chunk. A Components V2 message holds at
 * most 4000 characters of text in total; the rest is left for the
 * "Also nominated in …" heading on the first chunk.
 */
export const LINK_LIST_CHUNK_CHARS = 3800;

/**
 * Groups lines into chunks whose newline-joined length is at most maxChars.
 * Lines are never split; a line longer than maxChars gets a chunk of its own.
 */
export function chunkLines(lines: string[], maxChars: number): string[] {
  const chunks: string[] = [];
  let current = '';

  for (const line of lines) {
    const candidate = current === '' ? line : `${current}\n${line}`;
    if (current === '' || candidate.length <= maxChars) {
      current = candidate;
    } else {
      chunks.push(current);
      current = line;
    }
  }

  if (current !== '') {
    chunks.push(current);
  }
  return chunks;
}

/** The fields of a ranked nomination the recap's pure logic needs. */
export interface RecapEntry {
  message_link: string;
  nominator: string;
  author_id: string | null;
  score: number;
}

/**
 * One link-list line. Credits the message's author, falling back to the
 * nominator for rows whose author is unknown. Messages are sent with
 * pings disabled, so the mention renders as a name and notifies no one.
 */
export function formatLinkLine(entry: RecapEntry): string {
  const credited = entry.author_id ?? entry.nominator;
  return `- 🏆 ${entry.score} · <@${credited}> · [Jump to message](${entry.message_link})`;
}

/**
 * Text of the recap's header message.
 * @param total nominations made in the month (including any whose message is gone)
 * @param shown how many get a full post below the header
 */
export function buildHeaderText(greeting: string, monthLabel: string, total: number, shown: number): string {
  const count = total === 1 ? '1 nomination' : `${total} nominations`;
  const intro = shown < total ? `Here are the top ${shown}:` : 'Here they are:';
  return [greeting, `## 🏆 The best of ${monthLabel}`, `${count} this month. ${intro}`, '(Happy Sam?)'].join('\n');
}

/**
 * Splits rank-ordered nominations into the ones that get a full post and the
 * rest. Walks `ranked` in order, fetching each candidate's message until it
 * has `count`. A nomination whose fetch fails (message deleted, or a transient
 * error) is dropped from both lists and the next one takes its place.
 * Nominations after the top are not fetched.
 */
export async function selectTopPostable<T extends { message_link: string }, M>(
  ranked: T[],
  fetchMessage: (messageLink: string) => Promise<M>,
  count: number = RECAP_TOP_COUNT
): Promise<{ top: { nomination: T; message: M }[]; rest: T[] }> {
  const top: { nomination: T; message: M }[] = [];
  const rest: T[] = [];

  for (const nomination of ranked) {
    if (top.length >= count) {
      rest.push(nomination);
      continue;
    }
    try {
      const message = await fetchMessage(nomination.message_link);
      top.push({ nomination, message });
    } catch {
      // Dropped: its link would lead nowhere.
    }
  }

  return { top, rest };
}
