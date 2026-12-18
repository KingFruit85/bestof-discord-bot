# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

A Discord bot (TypeScript, discord.js v14, Node.js ESM) that lets server members nominate messages for a "best-of" collection. Nominations are voted on with reactions, randomly reposted to a configured channel on a schedule, and can be summarized in an opt-in monthly recap. Persistence is PostgreSQL via `pg`. Deployed to Fly.io (see `Dockerfile` / `fly.toml`).

`dashboard/` is a separate, read-only Next.js app for inspecting the database (see `dashboard/README.md`). It has its own `package.json` and shares no code with the bot; the bot's `tsconfig.json`, Docker image, and Fly deploy workflow all exclude it.

## Commands

```bash
npm run dev          # tsx watch src/index.ts — run bot with live reload
npm run build         # tsc -> dist/
npm run start         # node dist/index.js — run built bot (production)
npm run type-check    # tsc --noEmit
npm test              # node --import tsx --test "test/**/*.test.ts"
npm run register       # tsx src/register-commands.ts — push slash/context-menu commands to Discord
npm run init-db        # tsx src/config/init-db.ts — apply src/config/schema.sql
npm run backfill-authors  # fill nominations.author_id from Discord (--dry-run to only look up); idempotent
```

Run a single test file directly (the `test` script's glob is just a convenience wrapper):
```bash
node --import tsx --test test/picker.test.ts
```

Pushing to `main` deploys to production immediately via `.github/workflows/fly-deploy.yml` (`flyctl deploy --remote-only`). CI does **not** run tests or type-check, so run `npm test` and `npm run type-check` before pushing to `main`.

Required env vars (`.env`, loaded via `dotenv`): `DISCORD_TOKEN`, `CLIENT_ID`, `DATABASE_URL`, `PUBLIC_KEY`. Each deploy applies `schema.sql` (see Database), so schema changes need no manual step in production. After adding/changing a slash or context-menu command definition, re-run `npm run register`.

## Architecture

### Feature-sliced modules with subpath imports

Code is organized by feature under `src/features/{nominations,voting,scheduling,guild_config}/`, plus `src/config/` (DB pool + schema) and `src/shared/` (cross-feature helpers). Each feature has an `index.ts` that re-exports its public surface, and cross-feature imports **always** go through subpath import aliases defined in both `package.json`’s `imports` field and `tsconfig.json`’s `paths` — never via relative paths across feature boundaries:

- `#config` → `src/config/index.ts` (DB pool, `query()`, init/close/test helpers)
- `#shared` → `src/shared/index.ts` (`EmbedHelper`, `GreetingHelper`, `MessageHelper`)
- `#nominations`, `#voting`, `#scheduling`, `#guild-config` → each feature's `index.ts`

Note the runtime mapping in `package.json` points at `dist/...js` (compiled output), while `tsconfig.json` points at `src/...ts` for type-checking — `npm run dev` uses `tsx` which resolves TS directly, but `npm start` requires `npm run build` to have produced `dist/` first.

Within a feature, the typical file split is:
- `queries.ts` — raw SQL via `query()` from `#config`, plus the row-shaped TypeScript interfaces
- `service.ts` — business logic composed from queries (and possibly other features)
- `handlers.ts` — discord.js interaction handlers (slash commands, buttons, select menus) that call into services
- `commands.ts` — `SlashCommandBuilder`/`ContextMenuCommandBuilder` definitions (registered via `register-commands.ts`)

Some features omit files that don't apply (e.g. `voting` has no `handlers.ts`/`commands.ts` because its entry points live elsewhere: vote buttons are dispatched from `index.ts`, and trophy-reaction votes come through `nominations/handlers.ts`; `guild_config` has an empty `service.ts` since its logic lives directly in `handlers.ts`/`database.ts`).

### Interaction flow

`src/index.ts` is a single `discord.js` `Client` with one central `Events.InteractionCreate` listener that dispatches by interaction type/customId to feature handlers — there is no generic command router. When adding a new command or component, wire it into this switch/if-chain in `index.ts` and add its `customId` constant to the relevant feature's `handlers.ts` (see `NOMINATION_CHANNEL_SELECT_ID` etc. in `guild_config/handlers.ts` for the pattern). Button custom IDs encode state as `action_subaction_id` (e.g. `vote_up_42`) and are parsed by splitting on `_`.

Besides `InteractionCreate`, `index.ts` listens to `MessageReactionAdd`/`MessageReactionRemove` (hence the `Partials.Message/Reaction/User` client config — handlers must `.fetch()` partials first). A 🏆 reaction on any message either creates a nomination or adds a vote (`handleTrophyReactionAdd` in `nominations/handlers.ts`).

**Voting is first-method-wins.** Each vote row records a `source` (`'button'` or `'reaction'`). Whichever source a user votes with first owns that user's vote on that nomination, and votes from the other source are ignored (`decideVoteAction` in `voting/queries.ts`). Removing a trophy reaction sets `vote_value = 0` rather than deleting the row, and `activeSourceOf` treats such rows as unowned so the other method can then claim the vote.

`index.ts` also starts a bare `http` server on `PORT` (default 3000) purely to satisfy Fly.io's health check — it serves no application traffic.

### Scheduling

`Scheduler` (`features/scheduling/scheduler.ts`) polls every 5 minutes but only executes work between 08:00–10:00 server time, checking `guild_config.next_random_post` against `NOW()` (`getDueGuilds` in `scheduling/queries.ts`) for random posts, and the 1st-of-month for recaps. Scheduler tick errors are caught and logged rather than crashing the process.

Random-post selection is decoupled from Discord I/O via `pickPostableNomination` (`scheduling/picker.ts`), a dependency-injected picker: it pulls a weighted-random not-yet-posted nomination, tries to fetch the underlying Discord message, and if the message is gone (deleted), records it in `schedule_history` so it's excluded going forward and retries with the next candidate (up to `maxAttempts`, default 10). `schedule_history` records both outcomes via its `status` column (`'posted'` or `'skipped'`). A guild's history is cleared, starting a new cycle, in two cases. The first is before picking, when `shouldStartNewCycle` (`scheduling/cycle.ts`) sees at least `RESET_THRESHOLD` (90%) of postable nominations (total minus skipped) posted. This stops late-cycle pools being dominated by recent nominations. The second, as a fallback, is when the candidate pool is exhausted. Skipped rows are cleared on reset too. `markUnpostable` fires on *any* fetch failure, including transient ones, so skips are deliberately not permanent. The dashboard duplicates `RESET_THRESHOLD` in `dashboard/lib/format.ts`; keep the two in sync.

A nomination joins the pool only when it is `MIN_AGE_DAYS` (30, in `scheduling/cycle.ts`) days old. Younger nominations also do not count toward the 90% threshold. A NULL `created_at` counts as old enough. `getRandomUnpostedNomination` picks one row in SQL, with a chance in proportion to the days the nomination has waited in the pool, plus 1. It uses the Efraimidis–Spirakis key `ORDER BY -LN(1.0 - random()) / weight LIMIT 1`. Do not replace it with `ORDER BY random() * weight`, which is biased. The wait starts at `nominations.waiting_since`. If that is NULL, the wait starts when the nomination reaches the minimum age. `clearScheduleHistory` restarts the wait of every nomination in the old cycle's history, posted or skipped, in the same statement as the delete. It never sets a wait start before the nomination reaches the minimum age. Leftovers keep their wait, so they keep their lead over nominations that join later. Skipped nominations restart so that dead links do not build up weight and use up the picker's attempts. Weighting by message age was rejected because it makes each cycle run from oldest to newest. `schema.sql` seeds `waiting_since` once, when it adds the column. The seed is guarded by a column check so that a re-run of `init-db` does not overwrite values that the bot set. The dashboard duplicates `MIN_AGE_DAYS` in `dashboard/lib/format.ts`; keep the two in sync, and keep the `30 days` in the `schema.sql` seed the same. The weighting is SQL, so no unit test covers it; check changes to it against a real Postgres.

The dependency injection in `pickPostableNomination` is what makes `picker.ts` unit-testable without a live Discord client (see `test/picker.test.ts` for the faking pattern).

The monthly recap (`postMonthlyRecap`) posts a header, then the previous month's top `RECAP_TOP_COUNT` (5) nominations by score (`SUM(vote_value)`, ties to the earlier nomination) as full posts, then the rest as a link list split by `chunkLines` across as many messages as needed. Top candidates whose message can't be fetched are replaced by the next-ranked nomination and left out of the list; list entries are not fetched. The header and list are Components V2 containers; the top posts are built by `buildNominationPost` via `sendNominationPost`, which random reposts also use. No recap message pings anyone (random reposts still ping the author). The selection and formatting logic is pure, in `scheduling/recap.ts`. De-duplication is `recap_history`: every tick on the 1st calls `postMonthlyRecap`, which returns early once `isRecapClaimed`. Otherwise it fetches the top messages and only then calls `claimRecap` (an atomic insert), before sending anything. If no top message could be fetched (a Discord outage looks the same as all being deleted), or the header send fails, nothing is claimed (or the claim is released), so the next tick retries. A failure after the header leaves a partial recap and is not retried. An empty month is never claimed. The 1st is judged in the process timezone but the month in Postgres's `current_date`, so the two must share a timezone (both UTC today).

### Nomination authors

`nominations.author_id` records who wrote the nominated message, set from `message.author.id` in `createAndPostNomination`. Rows from before 2026-11-08 were filled by `src/scripts/backfill-authors.ts` (the loop itself is `nominations/backfill.ts`, unit-tested); four whose messages were already deleted stay NULL. Nominations imported from the old bot (before 2025-12-12) mostly have `nominator` equal to the author, so their real nominator is treated as unknown by the dashboard (`NOMINATOR_KNOWN_SINCE` in `dashboard/lib/queries.ts`).

### Context messages

The "Add Nomination" context-menu flow first shows an ephemeral picker (`promptForContextMessages`) letting the nominator attach up to `MAX_CONTEXT_SELECTIONS` (3) context messages. They choose either from a select menu of the preceding `MAX_CONTEXT_CANDIDATES` (10) messages (`nominations/context-picker.ts`), or via an **Add by link…** button that opens a modal for pasting message links, parsed by `parseContextLinkInput` (`nominations/context-links.ts`, unit-tested). Linked messages must be in the same server and older than the nominated message, and `resolveContextLinks` requires the nominator to be able to read the channel (for private threads, to be a member or have Manage Threads, since thread permissions are inherited from the parent) so the bot can't be used to surface messages the nominator can't see; every failure gets the same generic error so hidden channels aren't confirmed. Any bad link rejects the whole submission and re-shows the picker with the errors. A dismissed modal sends no event, so the picker is an event loop over one component collector plus a modal wait per click. The picker is shown even when there are no preceding messages (without the dropdown), so nominating a channel's first message is no longer instant. A `null` return means the 5-minute picker timed out (or its channel was deleted), and the handler must return without nominating. Skipping returns `[]` and proceeds normally. Because the picker calls `deferReply` on the interaction, the rest of the handler uses `editReply`, not `reply`.

Selected messages are stored as links in `nominations.context_message_links` (`TEXT[]`) and **re-fetched from Discord at repost time** (`scheduling/service.ts`) rather than snapshotted, so deleted context messages simply drop out.

Select-option labels are capped by Discord at 100 **UTF-16 code units** (JavaScript `.length`), not code points. `buildContextOptionLabel` truncates by UTF-16 length without splitting surrogate pairs. A code-point-based truncation previously crashed production on emoji-heavy messages, so keep this logic if you touch it.

### Nomination posts

Nomination posts are Components V2 messages built by `buildNominationPost` (`shared/nomination-post.ts`), used for the origin-channel post, the crosspost, random reposts and the recap's top posts. Layout: the greeting as a top-level text component, then a gold container with any replied-to and user-selected context messages (one image each), the nominated message with a media gallery of up to `MAX_GALLERY_ITEMS` (10) images and videos (`+N more` links to the original past that), and a vote line. Origin posts also carry the 🔥/💩 buttons; crossposts show only the jump link; reposts show static counts.

The vote line has the fixed component id `VOTE_TEXT_ID`. `VotingService.refreshTailEmbed` finds it with `withVoteLine` and re-sends the message's serialised components with the new text. Fetched media carry signed CDN links that expire, so before the edit `pointMediaAtUploads` points the post's own uploads back at `attachment://<filename>` and passes them as the edit's `attachments` to keep them (checked against Discord in the 2026-12-18 dry run). A V2 post's uploads never appear in `message.attachments`, so don't use that to find them. Posts made before the switch (2026-12) use embeds with the vote counts in the last embed; `refreshTailEmbed` checks `MessageFlags.IsComponentsV2` and patches those through `EmbedHelper.getUpdatedTailEmbed`, so keep both paths.

V2 text pings, unlike embed text. Every post sets `allowedMentions` to `{ parse: [], users: pingUserIds }`, the users its greeting mentions, so a quoted `@everyone` or mention notifies no one. All text in one V2 message must total 4000 characters (`TEXT_BUDGET`); `fitText` cuts reply and context text first.

Attachments are re-uploaded because Discord's attachment links expire. `uniqueFilename` prefixes an index and replaces characters Discord would rewrite, so `attachment://` references keep matching (pasted screenshots are all `image.png`). Files over `MAX_MEDIA_ATTACHMENT_BYTES` (10 MB) become a link to the original message (attachment URLs expire). Discord allows 10 files per message, so `buildNominationPost` shares one budget (`MAX_FILES_PER_MESSAGE`) across `collectMedia` calls, with the nominated message first; images and videos past it count as overflow and audio is skipped. Reply and context messages keep at most one audio file each. V2 messages have no content, so link previews no longer unfurl; Tenor GIFs and link-preview images go in the gallery by URL.

### Database

No migration framework — `src/config/schema.sql` is applied idempotently via `npm run init-db`. Schema changes go into that file as idempotent statements (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`), and every deploy applies them: `fly.toml` runs `node dist/config/init-db.js` as the `release_command`, before the new version starts. If that command fails, the deploy stops before any Machine is updated. `init-db` reads `src/config/schema.sql` from the working directory, so the image must keep `src/`. You can still run `npm run init-db` yourself, for example against a local database.

`init-db.ts` only connects when run as the entry script (an `isMainModule` guard). Importing it must stay side-effect free; `test/init-db-import-safety.test.ts` enforces this. `query()` (`config/database.ts`) is a thin logging wrapper around a singleton `pg.Pool`; use `getClient()` directly only if you need an explicit transaction.

## Testing

Tests use Node's built-in test runner (`node:test`) with `tsx` for TS support — no Jest/Vitest. Only pure logic is unit-tested (the scheduling picker and cycle threshold, the recap's selection and formatting, nomination post building (media, text budget, vote line), the context picker's label/option builders, and `decideVoteAction`/`activeSourceOf`); anything touching a live `Client` or DB pool is exercised manually. When testing code that takes a discord.js object, prefer faking the minimal shape needed (see `fakeMessage`/`fakeAttachment` in `test/nomination-post.test.ts`) over instantiating real discord.js classes.
