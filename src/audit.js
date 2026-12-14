// The 'audit' job: a read-only snapshot of the Discord server.
//
// Strictly read-only: only fetch calls. Nothing is created, renamed, moved,
// deleted or edited, no message content is read (the bot has no
// MessageContent intent), and members are only counted (bots are listed by
// name). Webhooks are listed by name and channel, never their URLs.
import {
  ChannelType,
  GuildDefaultMessageNotifications,
  GuildExplicitContentFilter,
  GuildPremiumTier,
  GuildVerificationLevel,
  OverwriteType,
  PermissionFlagsBits,
  SnowflakeUtil,
} from 'discord.js';

// What Scribbles will need for the planned work.
// Forums and forum posts need the two thread permissions.
export const NEEDED = ['ManageRoles', 'ManageChannels', 'CreateEvents', 'ManageEvents', 'ViewChannel', 'SendMessages', 'EmbedLinks', 'UseApplicationCommands', 'CreatePublicThreads', 'SendMessagesInThreads'];

const TYPES = {
  [ChannelType.GuildText]: 'text',
  [ChannelType.GuildVoice]: 'voice',
  [ChannelType.GuildCategory]: 'category',
  [ChannelType.GuildAnnouncement]: 'announcement',
  [ChannelType.GuildStageVoice]: 'stage',
  [ChannelType.GuildForum]: 'forum',
  [ChannelType.GuildMedia]: 'media',
};

// Fetches something optional; returns {available:false, reason} if Discord
// refuses (usually a missing permission) instead of failing the whole audit.
async function optional(fn, needs) {
  try {
    return { available: true, items: await fn() };
  } catch (e) {
    const reason = e?.code === 50013 || e?.status === 403
      ? `Scribbles lacks the ${needs} permission`
      : `Discord error: ${e?.message ?? e}`;
    return { available: false, reason, items: [] };
  }
}

// The member list comes over the gateway, which Discord rate-limits
// (e.g. right after another audit). Wait as told and try once more.
export async function fetchMembers(guild) {
  try {
    return await guild.members.fetch();
  } catch (e) {
    const wait = /rate limited\. Retry after ([\d.]+) seconds/i.exec(e?.message ?? '');
    if (!wait || Number(wait[1]) > 60) throw e;
    await new Promise((r) => setTimeout(r, Math.ceil(Number(wait[1]) * 1000) + 500));
    return guild.members.fetch();
  }
}

export async function audit(client, guildId, version) {
  const guild = await client.guilds.fetch({ guild: guildId, force: true });
  await guild.fetch();
  const [owner, members, roles, channels] = await Promise.all([
    guild.fetchOwner(),
    fetchMembers(guild),
    guild.roles.fetch(),
    guild.channels.fetch(),
  ]);
  const me = guild.members.me ?? await guild.members.fetchMe();
  const everyone = guild.roles.everyone;
  const myTop = me.roles.highest;

  const nameOf = (type, id) => {
    if (type === OverwriteType.Role) return id === guild.id ? '@everyone' : `@${roles.get(id)?.name ?? `unknown role ${id}`}`;
    const m = members.get(id);
    return m ? m.user.username : `unknown member ${id}`;
  };

  const roleList = [...roles.values()]
    .sort((a, b) => b.position - a.position)
    .map((r) => ({
      id: r.id,
      name: r.name,
      position: r.position,
      color: r.hexColor,
      hoist: r.hoist,
      mentionable: r.mentionable,
      managed: r.managed,
      managed_by: r.tags?.botId ? `bot ${members.get(r.tags.botId)?.user.username ?? r.tags.botId}`
        : r.tags?.integrationId ? 'integration'
          : r.tags?.premiumSubscriberRole ? 'Server Booster role' : null,
      permissions: r.permissions.toArray(),
      member_count: r.id === guild.id ? members.size : r.members.size,
    }));

  const channelList = [...channels.values()]
    .filter((c) => c && TYPES[c.type])
    .map((c) => ({
      id: c.id,
      name: c.name,
      type: TYPES[c.type],
      parent_id: c.parentId ?? null,
      parent_name: c.parent?.name ?? null,
      position: c.rawPosition ?? c.position ?? 0,
      topic: c.topic ?? null,
      // Metadata only. The last message's time comes from its id
      // (Discord ids carry their creation time); no message is fetched.
      created_at: c.createdAt?.toISOString() ?? null,
      last_message_at: c.lastMessageId ? new Date(Number(SnowflakeUtil.timestampFrom(c.lastMessageId))).toISOString() : null,
      slowmode: c.rateLimitPerUser ?? 0,
      nsfw: Boolean(c.nsfw),
      hidden_from_everyone: !c.permissionsFor(everyone).has(PermissionFlagsBits.ViewChannel),
      synced_with_category: c.parent ? Boolean(c.permissionsLocked) : null,
      // Sorted (role overwrites first, then by ID): Discord's order varies.
      overwrites: [...c.permissionOverwrites.cache.values()].sort((a, b) => (a.type - b.type) || (BigInt(a.id) < BigInt(b.id) ? -1 : 1)).map((o) => ({
        target_type: o.type === OverwriteType.Role ? 'role' : 'member',
        target_id: o.id,
        target_name: nameOf(o.type, o.id),
        allow: o.allow.toArray(),
        deny: o.deny.toArray(),
      })),
    }));

  const [integrations, webhooks, events, emojis, stickers] = await Promise.all([
    optional(async () => [...(await guild.fetchIntegrations()).values()].map((i) => ({
      name: i.name, type: i.type, enabled: i.enabled !== false, application: i.application?.name ?? null,
    })), 'Manage Server'),
    optional(async () => [...(await guild.fetchWebhooks()).values()].map((w) => ({
      name: w.name, channel: channels.get(w.channelId)?.name ?? w.channelId, type: w.type,
    })), 'Manage Webhooks'),
    optional(async () => [...(await guild.scheduledEvents.fetch()).values()].map((e) => ({
      name: e.name,
      start: e.scheduledStartAt?.toISOString() ?? null,
      end: e.scheduledEndAt?.toISOString() ?? null,
      channel: e.channel?.name ?? e.entityMetadata?.location ?? null,
      status: e.status,
    })), 'View Channels'),
    optional(async () => (await guild.emojis.fetch()).size, 'View Channels'),
    optional(async () => (await guild.stickers.fetch()).size, 'View Channels'),
  ]);

  const myPerms = me.permissions.toArray();
  const flags = [];
  for (const r of roleList) {
    if (r.id !== guild.id && r.permissions.includes('Administrator')) {
      flags.push({ kind: 'admin_role', subject: `Role @${r.name}`, detail: `has Administrator (${r.member_count} member${r.member_count === 1 ? '' : 's'}${r.managed ? `, managed by ${r.managed_by ?? 'an integration'}` : ''})` });
    }
  }
  const everyoneRole = roleList.find((r) => r.id === guild.id);
  const risky = everyoneRole.permissions.filter((p) => p === 'MentionEveryone' || p === 'Administrator' || p.startsWith('Manage'));
  if (risky.length) {
    flags.push({ kind: 'everyone_permissions', subject: 'Role @everyone', detail: `grants ${risky.join(', ')}` });
  }
  for (const r of roleList) {
    if (r.position > myTop.position) {
      flags.push({ kind: 'above_scribbles', subject: `Role @${r.name}`, detail: `is above Scribbles' own highest role (${myTop.id === guild.id ? '@everyone: Scribbles has no role of its own' : `@${myTop.name}`}), so Scribbles cannot manage it` });
    }
  }

  return {
    schema: 1,
    taken_at: new Date().toISOString(),
    bot: { username: client.user.username, version },
    server: {
      id: guild.id,
      name: guild.name,
      owner: { id: owner.id, name: owner.user.username },
      verification_level: GuildVerificationLevel[guild.verificationLevel],
      default_notifications: GuildDefaultMessageNotifications[guild.defaultMessageNotifications],
      explicit_content_filter: GuildExplicitContentFilter[guild.explicitContentFilter],
      rules_channel: guild.rulesChannel ? { id: guild.rulesChannel.id, name: guild.rulesChannel.name } : null,
      system_channel: guild.systemChannel ? { id: guild.systemChannel.id, name: guild.systemChannel.name } : null,
      features: [...guild.features].sort(),
      boost_tier: GuildPremiumTier[guild.premiumTier],
      boost_count: guild.premiumSubscriptionCount ?? 0,
      member_count: guild.memberCount,
      emoji_count: emojis.available ? emojis.items : null,
      sticker_count: stickers.available ? stickers.items : null,
    },
    roles: roleList,
    channels: channelList,
    bots: [...members.values()].filter((m) => m.user.bot).map((m) => ({ id: m.id, name: m.user.username })),
    integrations,
    webhooks,
    scheduled_events: events,
    scribbles: {
      highest_role: { id: myTop.id, name: myTop.name, position: myTop.position },
      permissions: myPerms,
      needed: NEEDED,
      missing: myPerms.includes('Administrator') ? [] : NEEDED.filter((p) => !myPerms.includes(p)),
    },
    flags,
  };
}
