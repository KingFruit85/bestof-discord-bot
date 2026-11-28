import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  type Client,
  EmbedBuilder,
  LabelBuilder,
  type Message,
  type MessageComponentInteraction,
  type MessageContextMenuCommandInteraction,
  MessageFlags,
  type MessageReaction,
  ModalBuilder,
  type ModalSubmitInteraction,
  type PartialMessageReaction,
  type PartialUser,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  TextChannel,
  TextInputBuilder,
  TextInputStyle,
  type User,
} from 'discord.js';
import { EmbedHelper, GreetingHelper, MessageHelper, type MessageRef } from '#shared';
import { addOrUpdateVote, type VotingService, type VoteSource } from '#voting';
import { updateNominationMessageId, getNominationByLink, type NominationService } from '#nominations';
import { getGuildConfig } from '#guild-config';
import { buildContextSelectMenuOptions, MAX_CONTEXT_CANDIDATES, MAX_CONTEXT_SELECTIONS } from './context-picker.js';
import { parseContextLinkInput } from './context-links.js';

const CHRIS_USER_ID = '317070992339894273';
const TROPHY_EMOJI = '🏆';

interface NominationOutcome {
  status: 'created' | 'already_nominated' | 'already_nominated_unknown' | 'failed';
}

const CONTEXT_SELECT_CUSTOM_ID = 'nomination_context_select';
const CONTEXT_SKIP_CUSTOM_ID = 'nomination_context_skip';
const CONTEXT_LINK_BUTTON_CUSTOM_ID = 'nomination_context_link';
const CONTEXT_LINK_INPUT_CUSTOM_ID = 'nomination_context_link_input';
const CONTEXT_PICKER_CUSTOM_IDS = [CONTEXT_SELECT_CUSTOM_ID, CONTEXT_SKIP_CUSTOM_ID, CONTEXT_LINK_BUTTON_CUSTOM_ID];
const CONTEXT_PICKER_TIMEOUT_MS = 5 * 60_000;
const CONTEXT_PROMPT = 'Does this nomination need extra context from earlier messages?';
const MAX_ERROR_LINES = 10;

type PickerEvent =
  | { kind: 'component'; interaction: MessageComponentInteraction }
  | { kind: 'modal'; interaction: ModalSubmitInteraction }
  | { kind: 'timeout' };

function buildContextLinkModal(customId: string, previousInput: string): ModalBuilder {
  const input = new TextInputBuilder()
    .setCustomId(CONTEXT_LINK_INPUT_CUSTOM_ID)
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('https://discord.com/channels/…')
    .setRequired(true)
    .setMaxLength(1000);
  if (previousInput) {
    input.setValue(previousInput);
  }

  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle('Add context by link')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel(`Message links (up to ${MAX_CONTEXT_SELECTIONS}, one per line)`)
        .setDescription('Right-click a message → Copy Message Link')
        .setTextInputComponent(input)
    );
}

/**
 * Fetches linked context messages, checking each is in this guild and readable
 * by the nominator. Every failure gets the same wording, so the reply never
 * confirms that a channel hidden from the nominator exists.
 */
async function resolveContextLinks(
  client: Client,
  nominatorId: string,
  guildId: string,
  refs: MessageRef[]
): Promise<{ messages: Message[]; errors: string[] }> {
  const results = await Promise.all(
    refs.map(async (ref): Promise<Message | string> => {
      const link = `https://discord.com/channels/${ref.guildId}/${ref.channelId}/${ref.messageId}`;
      try {
        const channel = await client.channels.fetch(ref.channelId);
        if (!channel || !channel.isTextBased() || channel.isDMBased() || channel.guildId !== guildId) {
          throw new Error('channel missing, not text-based, or outside this guild');
        }
        // The bot can read channels the nominator can't (e.g. mod channels);
        // without this check a nominator could surface them in a public post.
        const member = await channel.guild.members.fetch(nominatorId);
        const permissions = channel.permissionsFor(member);
        if (!permissions.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
          throw new Error('nominator cannot read this channel');
        }
        // Thread permissions come from the parent channel, so a private thread
        // additionally needs the nominator to be in it (or able to manage threads).
        if (channel.type === ChannelType.PrivateThread && !permissions.has(PermissionFlagsBits.ManageThreads)) {
          await channel.members.fetch({ member: nominatorId, force: true }); // throws if they're not a member
        }
        return await channel.messages.fetch(ref.messageId);
      } catch (error) {
        console.error(`Could not load context link ${link}:`, error);
        return `${link}: couldn't load that message`;
      }
    })
  );

  return {
    messages: results.filter((r): r is Message => typeof r !== 'string'),
    errors: results.filter((r): r is string => typeof r === 'string'),
  };
}

/**
 * Shows an ephemeral picker letting the nominator attach up to
 * MAX_CONTEXT_SELECTIONS context messages, either from the preceding
 * MAX_CONTEXT_CANDIDATES channel messages or by pasting links into a modal.
 * Returns the chosen messages oldest-first, an empty array if skipped, or
 * null if the picker timed out (in which case the nomination should NOT
 * proceed — the reply has already been updated to say so).
 */
async function promptForContextMessages(
  interaction: MessageContextMenuCommandInteraction,
  message: Message
): Promise<Message[] | null> {
  // Ack immediately, before any awaits that could blow Discord's 3-second
  // interaction ack window (e.g. the message fetch below under latency).
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const channel = message.channel as TextChannel;

  let candidates: Message[];
  try {
    const preceding = await channel.messages.fetch({ limit: MAX_CONTEXT_CANDIDATES, before: message.id });
    candidates = [...preceding.values()];
  } catch (error) {
    console.error('Error fetching preceding messages for nomination context picker:', error);
    candidates = [];
  }

  // With no preceding messages (e.g. the first message in a thread) the
  // dropdown is omitted, but the picker is still shown so links can be added.
  const renderPicker = (errors: string[] = []) => {
    const components: (ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>)[] = [];

    if (candidates.length > 0) {
      components.push(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(CONTEXT_SELECT_CUSTOM_ID)
            .setPlaceholder('Select up to 3 messages for context (optional)')
            .setMinValues(1)
            .setMaxValues(Math.min(MAX_CONTEXT_SELECTIONS, candidates.length))
            .addOptions(buildContextSelectMenuOptions(candidates))
        )
      );
    }

    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(CONTEXT_SKIP_CUSTOM_ID)
          .setLabel('Skip / no context')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(CONTEXT_LINK_BUTTON_CUSTOM_ID)
          .setLabel('Add by link…')
          .setEmoji('🔗')
          .setStyle(ButtonStyle.Primary)
      )
    );

    if (errors.length === 0) {
      return { content: CONTEXT_PROMPT, components };
    }

    const shown = errors.slice(0, MAX_ERROR_LINES);
    const content = [
      "Couldn't use those links, so nothing was added:",
      ...shown.map((error) => `• ${error}`),
      ...(errors.length > shown.length ? [`• …and ${errors.length - shown.length} more`] : []),
      '',
      CONTEXT_PROMPT,
    ].join('\n');
    return { content, components };
  };

  await interaction.editReply(renderPicker());
  const replyMessage = await interaction.fetchReply();

  // Every source of input (one component collector for the whole picker, plus
  // one awaitModalSubmit per "Add by link…" click) feeds a single queue. A
  // dismissed modal sends no event at all, so the picker has to keep
  // listening for clicks while a modal is open instead of awaiting the modal.
  const events: PickerEvent[] = [];
  let wake: (() => void) | undefined;
  const push = (event: PickerEvent) => {
    events.push(event);
    wake?.();
  };
  const nextEvent = async (): Promise<PickerEvent> => {
    while (events.length === 0) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    return events.shift()!;
  };

  const deadline = Date.now() + CONTEXT_PICKER_TIMEOUT_MS;
  const collector = replyMessage.createMessageComponentCollector({
    filter: (i) => i.user.id === interaction.user.id && CONTEXT_PICKER_CUSTOM_IDS.includes(i.customId),
    time: CONTEXT_PICKER_TIMEOUT_MS,
  });
  collector.on('collect', (i) => push({ kind: 'component', interaction: i }));
  collector.on('end', (_collected, reason) => {
    // 'time' is the deadline; others (channel/thread/message deleted) also mean nobody can answer.
    if (reason !== 'done') push({ kind: 'timeout' });
  });

  let modalCount = 0;
  let lastLinkInput = '';

  try {
    while (true) {
      const event = await nextEvent();

      if (event.kind === 'timeout') {
        console.error('Nomination context picker timed out waiting for a selection');
        await interaction
          .editReply({
            content: 'Context selection timed out; nomination cancelled. Please try again.',
            components: [],
          })
          .catch((error) => console.error('Error editing timed-out context picker:', error));
        return null;
      }

      if (event.kind === 'modal') {
        const submit = event.interaction;
        if (!submit.isFromMessage()) continue; // always true for a modal opened from a button
        // Ack within 3 seconds; fetching the links below can take longer. A
        // failed ack is logged, not fatal: the submitted text is already in
        // hand and the picker is edited through the original interaction.
        await submit.deferUpdate().catch((error) => console.error('Error acknowledging context-link modal:', error));
        // Remove the controls while checking, so clicks can't queue up unacknowledged.
        await interaction.editReply({ content: 'Checking links…', components: [] });

        lastLinkInput = submit.fields.getTextInputValue(CONTEXT_LINK_INPUT_CUSTOM_ID);
        const parsed = parseContextLinkInput(lastLinkInput, {
          guildId: message.guildId!,
          nominatedMessageId: message.id,
          max: MAX_CONTEXT_SELECTIONS,
        });

        let errors = parsed.errors;
        let linked: Message[] = [];
        if (errors.length === 0) {
          ({ messages: linked, errors } = await resolveContextLinks(
            interaction.client,
            interaction.user.id,
            message.guildId!,
            parsed.refs
          ));
        }

        if (errors.length > 0) {
          await interaction.editReply(renderPicker(errors));
          continue;
        }

        await interaction.editReply({ content: 'Adding linked context…', components: [] });
        return linked;
      }

      const clicked = event.interaction;

      if (clicked.customId === CONTEXT_LINK_BUTTON_CUSTOM_ID) {
        // Unique per click so a stale submission can't satisfy a newer wait.
        modalCount += 1;
        const modalCustomId = `nomination_context_links_${interaction.id}_${modalCount}`;
        try {
          await clicked.showModal(buildContextLinkModal(modalCustomId, lastLinkInput));
        } catch (error) {
          console.error('Error showing context-link modal:', error);
          continue;
        }
        clicked
          .awaitModalSubmit({
            filter: (m) => m.customId === modalCustomId && m.user.id === interaction.user.id,
            time: Math.max(deadline - Date.now(), 1_000),
          })
          .then((submit) => push({ kind: 'modal', interaction: submit }))
          .catch(() => {
            // Dismissed or never submitted. The collector's timeout covers the deadline.
          });
        continue;
      }

      if (clicked.customId === CONTEXT_SKIP_CUSTOM_ID) {
        try {
          await clicked.update({ content: 'Continuing without extra context…', components: [] });
        } catch (error) {
          console.error('Error acknowledging context-picker skip selection:', error);
        }
        return [];
      }

      if (clicked.isStringSelectMenu()) {
        const selectedIds = new Set(clicked.values);
        const selected = candidates
          .filter((candidate) => selectedIds.has(candidate.id))
          .sort((a, b) => a.createdTimestamp - b.createdTimestamp);

        try {
          await clicked.update({ content: 'Adding selected context…', components: [] });
        } catch (error) {
          console.error('Error acknowledging context-picker selection:', error);
        }
        return selected;
      }

      // Unreachable given the collector filter, but ack defensively so the
      // client doesn't show a stuck interaction.
      await clicked.deferUpdate().catch(() => {});
    }
  } finally {
    collector.stop('done');
  }
}

/**
 * Shared by both the context-menu path and the trophy-reaction path:
 * creates the nomination, builds the embeds, posts the announcement
 * (+ crosspost), persists the announcement message id, and records the
 * nominator's initial up-vote.
 */
async function createAndPostNomination(
  message: Message,
  nominator: User,
  client: Client,
  nominationService: NominationService,
  source: VoteSource,
  contextMessages: Message[] = []
): Promise<NominationOutcome> {
  const guildId = message.guildId!;
  const messageLink = message.url;
  const contextMessageLinks = contextMessages.map((m) => m.url);

  const result = await nominationService.addNomination(
    guildId,
    messageLink,
    nominator.id,
    message.author.id,
    contextMessageLinks
  );

  if (result.error === 'ALREADY_NOMINATED') {
    if (!result.nomination) {
      return { status: 'already_nominated_unknown' };
    }
    await addOrUpdateVote(result.nomination.id, nominator.id, 'up', source);
    return { status: 'already_nominated' };
  }

  if (!(result.success && result.nomination)) {
    return { status: 'failed' };
  }

  const channel = message.channel as TextChannel;

  // create the embedded reply that'll be posted to the channel the comment
  // was nominated from
  let { embeds, files, mediaUrls } = await EmbedHelper.createNominationEmbeds(message, undefined, contextMessages);

  // Add nominator's vote to the nomination
  await addOrUpdateVote(result.nomination.id, nominator.id, 'up', source);

  const voteUpButton = new ButtonBuilder()
    .setCustomId(`vote_up_${result.nomination.id}`)
    .setLabel('🔥')
    .setStyle(ButtonStyle.Success);
  const voteDownButton = new ButtonBuilder()
    .setCustomId(`vote_down_${result.nomination.id}`)
    .setLabel('💩')
    .setStyle(ButtonStyle.Danger);

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(voteUpButton, voteDownButton);

  // Cross post to nomination channel as long as the origin isn't the nomination channel
  const guildConfig = await getGuildConfig(guildId);

  if (guildConfig?.allow_crossposts && guildConfig.nomination_channel) {
    try {
      const nominationChannel = await client.channels.fetch(guildConfig.nomination_channel);

      // This should prevent double posting in the nomination channel
      const originChannelIsNominationChannel = channel.id === nominationChannel?.id;

      let embedsWithoutVoteCounter = embeds.slice(0, -1);

      const tail = new EmbedBuilder().addFields({
        name: "🔗 Message Link",
        value: `[Jump to message](${message.url})`,
      });

      embedsWithoutVoteCounter.push(tail);

      if (nominationChannel && nominationChannel instanceof TextChannel && !originChannelIsNominationChannel) {
        await nominationChannel.send({
          content: [
            GreetingHelper.crosspostGreeting(channel, nominator, message),
            ...mediaUrls,
          ].join('\n'),
          embeds: embedsWithoutVoteCounter,
          files: files ?? [],
        });
      }
    } catch (error) {
      console.error(`Error crossposting nomination for guild ${guildId}:`, error);
      // Do not send error to user, just log it
    }
  }

  // Post announcement in the origin channel
  const replyMessage = await channel.send({
    content: [
      GreetingHelper.generalChannelGreeting(channel, nominator, message),
      ...mediaUrls,
    ].join('\n'),
    embeds,
    files: files ?? [],
    components: [row],
  });

  if (replyMessage) {
    await updateNominationMessageId(result.nomination.id, replyMessage.id);
  }

  return { status: 'created' };
}

export async function handleAddNomination(
  interaction: MessageContextMenuCommandInteraction,
  nominationService: NominationService,
) {
  const messageLink = interaction.targetMessage.url;
  const nominator = interaction.user;

  // this is the nominated message
  const message = await MessageHelper.getMessageFromLink(interaction.client, messageLink);

  // Validate message
  if (!message) {
    await interaction.reply({
      content: 'Could not find the message to nominate. It may have been deleted.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // early return if the message author is a bot or trying to nominate themselves
  if (message.author.bot) {
    await interaction.reply({
      content: 'You cannot nominate messages from bots.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (message.author.id === nominator.id && message.author.id !== CHRIS_USER_ID) {
    await interaction.reply({
      content: GreetingHelper.userNominatingOwnMessage(nominator),
    });
    return;
  }

  try {
    const contextMessages = await promptForContextMessages(interaction, message);
    if (contextMessages === null) {
      return;
    }

    const outcome = await createAndPostNomination(
      message,
      nominator,
      interaction.client,
      nominationService,
      'button',
      contextMessages
    );

    switch (outcome.status) {
      case 'created':
        await interaction.editReply({ content: 'Nomination submitted!' });
        break;
      case 'already_nominated':
        await interaction.editReply({
          content: "This message has already been nominated! Your vote has been added to the existing nomination if it wasn't already.",
        });
        break;
      case 'already_nominated_unknown':
        await interaction.editReply({
          content: 'This message has already been nominated, but the original nomination could not be retrieved.',
        });
        break;
      case 'failed':
        await interaction.editReply({
          content: 'There was an error adding this nomination.',
        });
        break;
    }
  } catch (error) {
    console.error('Error handling interaction:', error);
    await interaction.editReply({
      content: 'There was an error adding this nomination.',
      components: [],
    });
  }
}

export async function handleTrophyReactionAdd(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
  nominationService: NominationService,
  votingService: VotingService,
): Promise<void> {
  if (reaction.emoji.name !== TROPHY_EMOJI) return;

  let fullUser: User;
  let fullMessage: Message;

  try {
    fullUser = user.partial ? await user.fetch() : user;
    fullMessage = reaction.message.partial ? await reaction.message.fetch() : reaction.message;
  } catch (error) {
    console.error('Error fetching partial trophy reaction data:', error);
    return;
  }

  if (fullUser.bot || !fullMessage.guildId) return;

  const existingNomination = await getNominationByLink(fullMessage.url);

  if (!existingNomination) {
    if (fullMessage.author.bot) return;

    if (fullMessage.author.id === fullUser.id && fullMessage.author.id !== CHRIS_USER_ID) {
      await (fullMessage.channel as TextChannel).send({
        content: GreetingHelper.userNominatingOwnMessage(fullUser),
      });
      return;
    }

    const outcome = await createAndPostNomination(fullMessage, fullUser, fullMessage.client, nominationService, 'reaction');
    if (outcome.status === 'failed' || outcome.status === 'already_nominated_unknown') {
      console.error(`Trophy-reaction nomination did not complete cleanly (status: ${outcome.status}) for message ${fullMessage.url}`);
    }
    return;
  }

  await votingService.addOrUpdateVote(
    fullMessage.client,
    fullMessage.channelId,
    existingNomination.id,
    fullUser.id,
    'up',
    'reaction'
  );
}

export async function handleTrophyReactionRemove(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
  votingService: VotingService,
): Promise<void> {
  if (reaction.emoji.name !== TROPHY_EMOJI) return;

  let fullUser: User;
  let fullMessage: Message;

  try {
    fullUser = user.partial ? await user.fetch() : user;
    fullMessage = reaction.message.partial ? await reaction.message.fetch() : reaction.message;
  } catch (error) {
    console.error('Error fetching partial trophy reaction data:', error);
    return;
  }

  if (fullUser.bot || !fullMessage.guildId) return;

  const nomination = await getNominationByLink(fullMessage.url);
  if (!nomination) return;

  await votingService.removeReactionVote(
    fullMessage.client,
    fullMessage.channelId,
    nomination.id,
    fullUser.id
  );
}
