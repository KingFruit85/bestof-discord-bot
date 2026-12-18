import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EmbedBuilder } from 'discord.js';
import { EmbedHelper } from '../src/shared/embeds.js';

test('getUpdatedTailEmbed updates the vote fields of an old embed post and keeps the link', () => {
  const tail = new EmbedBuilder().addFields(
    { name: 'Up votes', value: '1', inline: true },
    { name: 'Down votes', value: '0', inline: true },
    { name: '🔗 Message Link', value: '[Jump to message](https://discord.com/channels/1/2/3)' }
  );

  const updated = EmbedHelper.getUpdatedTailEmbed(tail, 5, 2);

  assert.deepEqual(
    updated.data.fields?.map((f) => f.value),
    ['5', '2', '[Jump to message](https://discord.com/channels/1/2/3)']
  );
});
