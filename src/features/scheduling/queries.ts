import { type Nomination } from '../nominations/queries.js';
import { type GuildConfig } from '#guild-config';
import { query } from '#config';
import { type CycleProgress } from './cycle.js';

export type HistoryStatus = 'posted' | 'skipped';

export interface ScheduleHistory {
  id: number;
  guild_id: string;
  message_link: string;
  posted_at: Date;
  status: HistoryStatus;
}

export async function clearScheduleHistory(guildId: string, minAgeDays: number): Promise<void> {
  await query(
    `WITH cleared AS (
       DELETE FROM schedule_history WHERE guild_id = $1 RETURNING message_link
     )
     UPDATE nominations n
     SET waiting_since = GREATEST(NOW(), n.created_at + $2::int * interval '1 day')
     FROM cleared c
     WHERE n.guild_id = $1 AND n.message_link = c.message_link`,
    [guildId, minAgeDays]
  );
}

export async function addNominationToHistory(
  guildId: string,
  messageLink: string,
  status: HistoryStatus = 'posted'
): Promise<ScheduleHistory> {
  const result = await query<ScheduleHistory>(
    'INSERT INTO schedule_history (guild_id, message_link, status) VALUES ($1, $2, $3) RETURNING *',
    [guildId, messageLink, status]
  );

  if (result.rows.length === 0 || result.rows[0] == undefined) {
    throw new Error('Failed to insert into schedule history');
  }

  return result.rows[0];
}

export async function getCycleProgress(guildId: string, minAgeDays: number): Promise<CycleProgress> {
  // History is matched on message_link, like getRandomUnpostedNomination.
  // LATERAL takes one history row per nomination, in case a link was recorded twice.
  const result = await query<CycleProgress>(
    `SELECT count(*)::int AS total,
       count(*) FILTER (WHERE h.status = 'posted')::int AS posted,
       count(*) FILTER (WHERE h.status = 'skipped')::int AS skipped
     FROM nominations n
     LEFT JOIN LATERAL (
       SELECT sh.status FROM schedule_history sh
       WHERE sh.message_link = n.message_link
       ORDER BY sh.posted_at DESC
       LIMIT 1
     ) h ON true
     WHERE n.guild_id = $1 AND (n.created_at IS NULL OR n.created_at <= NOW() - $2::int * interval '1 day')`,
    [guildId, minAgeDays]
  );
  return result.rows[0] ?? { total: 0, posted: 0, skipped: 0 };
}

export async function getRandomUnpostedNomination(
  guildId: string,
  minAgeDays: number
): Promise<Nomination | null> {
  const result = await query<Nomination>(
    `SELECT n.*
     FROM nominations n
     WHERE n.guild_id = $1
       AND (n.created_at IS NULL OR n.created_at <= NOW() - $2::int * interval '1 day')
       AND NOT EXISTS (SELECT 1 FROM schedule_history sh WHERE sh.message_link = n.message_link)
     ORDER BY -LN(1.0 - random()) / (
       GREATEST(0, EXTRACT(EPOCH FROM NOW() - COALESCE(n.waiting_since, n.created_at + $2::int * interval '1 day', NOW())) / 86400) + 1
     )
     LIMIT 1`,
    [guildId, minAgeDays]
  );

  return result.rows[0] || null;
}


export async function getDueGuilds(): Promise<GuildConfig[]> {
    const result = await query<GuildConfig>(
        `SELECT *
         FROM guild_config
         WHERE random_post_schedule IS NOT NULL
           AND next_random_post <= NOW()`
    );
    return result.rows;
}

export async function updateNextPostTime(guildId: string, nextPostTime: Date): Promise<void> {
    await query(
        'UPDATE guild_config SET next_random_post = $1 WHERE guild_id = $2',
        [nextPostTime, guildId]
    );
}

/** A nomination with its vote score (up minus down; withdrawn reaction votes are 0). */
export interface RankedNomination extends Nomination {
  score: number;
}

/**
 * Last calendar month's nominations for a guild, best first. Ties go to the
 * earlier nomination, then the lower id, so the order is deterministic.
 */
export async function getRankedNominationsFromPreviousMonth(guildId: string): Promise<RankedNomination[]> {
  const result = await query<RankedNomination>(
    `SELECT n.*, COALESCE(SUM(v.vote_value), 0)::int AS score
     FROM nominations n
     LEFT JOIN votes v ON v.nomination_id = n.id
     WHERE n.guild_id = $1
       AND n.created_at >= date_trunc('month', current_date - interval '1 month')
       AND n.created_at < date_trunc('month', current_date)
     GROUP BY n.id
     ORDER BY score DESC, n.created_at ASC, n.id ASC`,
    [guildId]
  );
  return result.rows;
}

/** Whether last month's recap has already been claimed for this guild. */
export async function isRecapClaimed(guildId: string): Promise<boolean> {
  const result = await query<{ claimed: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM recap_history
       WHERE guild_id = $1
         AND recap_month = date_trunc('month', current_date - interval '1 month')
     ) AS claimed`,
    [guildId]
  );
  return result.rows[0]?.claimed ?? false;
}

/**
 * Records that last month's recap is being posted for this guild. Returns the
 * month as a label ("November 2026") if this call claimed it, or null if the
 * recap was already claimed. The month is computed in SQL, so it matches the
 * window of getRankedNominationsFromPreviousMonth and avoids JS timezone
 * conversion of a DATE.
 */
export async function claimRecap(guildId: string): Promise<string | null> {
  const result = await query<{ label: string }>(
    `INSERT INTO recap_history (guild_id, recap_month)
     VALUES ($1, date_trunc('month', current_date - interval '1 month'))
     ON CONFLICT DO NOTHING
     RETURNING to_char(recap_month, 'FMMonth YYYY') AS label`,
    [guildId]
  );
  return result.rows[0]?.label ?? null;
}

/**
 * Undoes claimRecap for last month, so the next tick retries. Only for when
 * nothing of the recap was posted.
 */
export async function releaseRecapClaim(guildId: string): Promise<void> {
  await query(
    `DELETE FROM recap_history
     WHERE guild_id = $1
       AND recap_month = date_trunc('month', current_date - interval '1 month')`,
    [guildId]
  );
}

export async function getRecapEnabledGuilds(): Promise<GuildConfig[]> {
    const result = await query<GuildConfig>(
        `SELECT *
         FROM guild_config
         WHERE enable_monthly_recap = true`
    );
    return result.rows;
}
