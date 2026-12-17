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
