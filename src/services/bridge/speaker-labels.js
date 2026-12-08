/**
 * @param {{
 *   userId: string,
 *   voiceChannel: import('discord.js').BaseGuildVoiceChannel,
 *   client: import('discord.js').Client,
 * }} options
 */
export function getDiscordSpeaker({ userId, voiceChannel, client }) {
  const member = voiceChannel.guild.members.cache.get(userId);
  const user = client.users.cache.get(userId);
  const name = member?.displayName ?? user?.displayName ?? user?.username ?? '';
  return {
    discordUserId: userId,
    displayName: name.replace(/\p{C}/gu, ' ').trim().slice(0, 100) || null,
  };
}
