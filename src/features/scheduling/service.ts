import {
  Client,
  ContainerBuilder,
  MessageFlags,
  TextChannel,
  TextDisplayBuilder,
  type Message,
  type MessageMentionOptions,
} from 'discord.js';
import {
  addNominationToHistory,
  claimRecap,
  clearScheduleHistory,
  getCycleProgress,
  getRandomUnpostedNomination,
  getRankedNominationsFromPreviousMonth,
  isRecapClaimed,
  releaseRecapClaim,
} from './queries.js';
import { pickPostableNomination } from './picker.js';
import { MIN_AGE_DAYS, shouldStartNewCycle } from './cycle.js';
import {
  LINK_LIST_CHUNK_CHARS,
  buildHeaderText,
  chunkLines,
  formatLinkLine,
  selectTopPostable,
} from './recap.js';
import { EmbedHelper, GreetingHelper, MessageHelper } from '#shared';
import { getGuildConfig, getNominationChannel } from '#guild-config';
import { getVoteCountsForNomination, type Votes } from '#voting';
import { type Nomination } from '#nominations';

/** Recap messages render mentions as names but notify no one. */
const NO_PINGS: MessageMentionOptions = { parse: [] };

/** Accent bar colour of the recap's Components V2 containers (gold). */
const RECAP_ACCENT = 0xf1c40f;

export class SchedulingService {
  private client: Client;

  constructor(client: Client) {
    this.client = client;
  }

  async postRandomNomination(guildId: string): Promise<void> {
    const nominationChannelId = await getNominationChannel(guildId);
    if (!nominationChannelId) {
      console.log(`No nomination channel configured for guild ${guildId}`);
      return;
    }

    // Nominations whose original message is gone are recorded in history so
    // they stop being picked, and another candidate is tried immediately.
    const picked = await pickPostableNomination({
      // Start a new cycle once most postable nominations have been posted, so
      // the remaining pool isn't dominated by recent nominations.
      shouldReset: async () => {
        const progress = await getCycleProgress(guildId, MIN_AGE_DAYS);
        const reset = shouldStartNewCycle(progress);
        if (reset) {
          console.log(
            `Guild ${guildId} has posted ${progress.posted} of ${progress.total - progress.skipped} postable nominations; starting a new cycle.`
          );
        }
        return reset;
      },
      getCandidate: () => getRandomUnpostedNomination(guildId, MIN_AGE_DAYS),
      resetHistory: () => clearScheduleHistory(guildId, MIN_AGE_DAYS),
      fetchMessage: (link) => MessageHelper.getMessageFromLink(this.client, link),
      markUnpostable: async (link) => {
        console.log(
          `Nomination message ${link} could not be fetched (likely deleted); excluding it from future scheduled posts.`
        );
        await addNominationToHistory(guildId, link, 'skipped');
      },
    });

    if (!picked) {
      console.log(`No postable nominations for guild ${guildId}`);
      return;
    }

    const { nomination, message } = picked;

    const votecounts = await getVoteCountsForNomination(nomination.id);

    try {
      const channel = await this.client.channels.fetch(nominationChannelId);
      if (channel && channel instanceof TextChannel) {
        await this.sendNominationPost(
          channel,
          nomination,
          message,
          votecounts,
          GreetingHelper.randomNominationMessage(message.author)
        );
        await addNominationToHistory(guildId, nomination.message_link);
        console.log(`Posted nomination ${nomination.id} to channel ${nominationChannelId}`);
      }
    } catch (error) {
      console.error(`Error posting nomination for guild ${guildId}:`, error);
    }
  }

  /**
   * Re-resolves a nomination's user-selected context messages. A context
   * message deleted since the nomination is silently dropped rather than
   * invalidating the whole post.
   */
  private async fetchContextMessages(nomination: Nomination): Promise<Message<true>[]> {
    return (
      await Promise.all(
        (nomination.context_message_links ?? []).map(async (link) => {
          try {
            return await MessageHelper.getMessageFromLink(this.client, link);
          } catch {
            return null;
          }
        })
      )
    ).filter((msg): msg is Message<true> => msg !== null);
  }

  /**
   * Sends one nomination as a full post: context, the message itself and the
   * vote tail embed (see EmbedHelper.createNominationEmbeds), with `greeting`
   * and any media URLs as the message text. Pass `allowedMentions` to control
   * pings; omitted, mentions in `greeting` notify as normal.
   */
  private async sendNominationPost(
    channel: TextChannel,
    nomination: Nomination,
    message: Message,
    votecounts: Votes,
    greeting: string,
    allowedMentions?: MessageMentionOptions
  ): Promise<void> {
    const contextMessages = await this.fetchContextMessages(nomination);
    const { embeds, files, mediaUrls } = await EmbedHelper.createNominationEmbeds(
      message,
      votecounts,
      contextMessages
    );
    const content = [greeting, ...mediaUrls].join('\n');
    await channel.send({
      content,
      embeds,
      files: files ?? [],
      ...(allowedMentions ? { allowedMentions } : {}),
    });
  }

  async postMonthlyRecap(guildId: string): Promise<void> {
    const guildConfig = await getGuildConfig(guildId);
    if (!guildConfig?.enable_monthly_recap) {
      return;
    }

    const nominationChannelId = guildConfig.nomination_channel;
    if (!nominationChannelId) {
      console.log(`No nomination channel configured for guild ${guildId} for monthly recap.`);
      return;
    }

    // Every tick on the 1st calls this; once claimed, skip before any Discord calls.
    if (await isRecapClaimed(guildId)) {
      return;
    }

    const ranked = await getRankedNominationsFromPreviousMonth(guildId);
    if (ranked.length === 0) {
      console.log(`No nominations from last month to post for guild ${guildId}.`);
      return;
    }

    const channel = await this.client.channels.fetch(nominationChannelId);
    if (!(channel instanceof TextChannel)) {
      console.log(`Nomination channel ${nominationChannelId} for guild ${guildId} is not a text channel; skipping monthly recap.`);
      return;
    }

    const { top, rest } = await selectTopPostable(ranked, (link) =>
      MessageHelper.getMessageFromLink(this.client, link)
    );
    if (top.length === 0) {
      // Not claimed, so the next tick retries; a Discord outage at 08:00
      // looks the same as every message being deleted.
      console.log(`None of last month's nominations for guild ${guildId} could be fetched; will retry on the next tick.`);
      return;
    }

    // Claimed before anything is sent: a failure after the header has been
    // sent leaves a partial recap rather than reposting everything on the next
    // tick (a header failure releases the claim).
    const monthLabel = await claimRecap(guildId);
    if (!monthLabel) {
      return; // claimed since the check above
    }

    let step = 'header';
    try {
      await channel.send({
        components: [this.recapContainer(
          buildHeaderText(GreetingHelper.monthlyRecapMessage(), monthLabel, ranked.length, top.length)
        )],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: NO_PINGS,
      });

      for (const [index, { nomination, message }] of top.entries()) {
        step = `top post #${index + 1} (nomination ${nomination.id})`;
        const votecounts = await getVoteCountsForNomination(nomination.id);
        await this.sendNominationPost(
          channel,
          nomination,
          message,
          votecounts,
          `**#${index + 1}** · 🏆 ${nomination.score} · by ${message.author}`,
          NO_PINGS
        );
      }

      const chunks = chunkLines(rest.map(formatLinkLine), LINK_LIST_CHUNK_CHARS);
      for (const [index, chunk] of chunks.entries()) {
        step = `link list part ${index + 1} of ${chunks.length}`;
        const text = index === 0 ? `### Also nominated in ${monthLabel}\n${chunk}` : chunk;
        await channel.send({
          components: [this.recapContainer(text)],
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: NO_PINGS,
        });
      }

      console.log(
        `Posted monthly recap for ${monthLabel} in guild ${guildId}: ${top.length} top posts, ${rest.length} listed.`
      );
    } catch (error) {
      if (step === 'header') {
        // Nothing was posted, so release the claim and let the next tick retry.
        // (If Discord did receive the header and only the response was lost,
        // the retry duplicates the header; better than losing the month.)
        try {
          await releaseRecapClaim(guildId);
          console.error(
            `Monthly recap header for ${monthLabel} in guild ${guildId} failed; claim released, retrying on the next tick:`,
            error
          );
        } catch (releaseError) {
          console.error(
            `Monthly recap header for ${monthLabel} in guild ${guildId} failed, and releasing the claim failed too, so it will not be retried:`,
            error,
            releaseError
          );
        }
        return;
      }
      console.error(
        `Monthly recap for ${monthLabel} in guild ${guildId} failed at ${step}; it will not be retried:`,
        error
      );
    }
  }

  /** A gold-accented Components V2 container holding one block of markdown. */
  private recapContainer(text: string): ContainerBuilder {
    return new ContainerBuilder()
      .setAccentColor(RECAP_ACCENT)
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(text));
  }
}
