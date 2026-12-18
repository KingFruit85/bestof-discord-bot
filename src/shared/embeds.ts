import { EmbedBuilder } from "discord.js";

/**
 * Nomination posts made before Components V2 used embeds, with the vote
 * counts in the last ("tail") embed. They still get votes, so the vote
 * updater keeps patching them with this. New posts use buildNominationPost.
 */
export class EmbedHelper {
    public static getUpdatedTailEmbed(
        tailEmbed: EmbedBuilder,
        upvotes: number,
        downvotes: number
    ): EmbedBuilder {
        const updatedFields = tailEmbed.data.fields?.map((field) => {
            if (field.name === "Up votes") {
                return { ...field, value: upvotes.toString() };
            }
            if (field.name === "Down votes") {
                return { ...field, value: downvotes.toString() };
            }
            return field;
        });

        tailEmbed.setFields(updatedFields || []);
        return tailEmbed;
    }
}
