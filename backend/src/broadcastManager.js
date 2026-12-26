import {
  getClients,
  deactivateClient,
  recordBroadcast,
  loadClientsFromFirestore,
  getAdminChatId
} from './storage.js';
import { getConnectedChannelsAndGroups } from './channelRegistry.js';

/**
 * Filter active non-banned clients by audience segment: 'all' | 'free' | 'vip'
 */
export function filterRecipientsBySegment(segment = 'all', includeAdmin = false) {
  const clients = getClients(true);
  const adminId = getAdminChatId();
  const now = Date.now();

  return clients.filter(c => {
    if (!includeAdmin && adminId && String(c.id) === adminId) {
      return false;
    }
    const isVip = Boolean(c.subscription?.expiresAt && new Date(c.subscription.expiresAt).getTime() > now);
    if (segment === 'vip') return isVip;
    if (segment === 'free') return !isVip;
    return true;
  });
}

/**
 * Build target list for any segment:
 * 'all' | 'free' | 'vip' | 'channels' | 'everywhere'
 * Also supports targeting a specific chat via options.targetChatId.
 */
export function resolveBroadcastTargets(segment = 'all', options = {}) {
  if (options.targetChatId) {
    return [{ id: options.targetChatId, targetType: 'channel' }];
  }

  const users = filterRecipientsBySegment(segment === 'everywhere' ? 'all' : segment, Boolean(options.includeAdmin))
    .map(u => ({ id: u.id, targetType: 'user' }));

  const channels = getConnectedChannelsAndGroups()
    .map(ch => ({ id: ch.id, targetType: 'channel' }));

  if (segment === 'channels') return channels;
  if (segment === 'everywhere') {
    const seen = new Set();
    const combined = [];
    for (const item of [...channels, ...users]) {
      const key = String(item.id);
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(item);
    }
    return combined;
  }

  return users;
}

/**
 * Broadcast ANY Telegram message (text, photo, video, document, audio, voice, animation/GIF, sticker)
 * with original or custom caption to users, connected channels/groups, or everywhere.
 */
export async function broadcastMessageToAll(bot, payload, options = {}) {
  const {
    text = null,
    fromChatId = null,
    messageId = null,
    caption = undefined,
    captionEntities = undefined,
    parseMode = 'HTML',
    delayMs = 45,
    onProgress = null
  } = payload || {};

  const validSegments = ['all', 'free', 'vip', 'channels', 'everywhere'];
  const segment = validSegments.includes(options.segment) ? options.segment : 'all';

  if (segment !== 'channels' && !options.targetChatId) {
    await loadClientsFromFirestore();
  }

  const recipients = resolveBroadcastTargets(segment, options);

  const summary = {
    segment,
    total: recipients.length,
    sent: 0,
    failed: 0,
    blocked: 0,
    channelsSent: 0,
    usersSent: 0,
    errors: []
  };

  for (let i = 0; i < recipients.length; i++) {
    const target = recipients[i];
    const chatId = target.id;

    let delivered = false;
    let attempt = 0;
    while (!delivered && attempt < 2) {
      attempt++;
      try {
        if (fromChatId && messageId) {
          const copyOpts = {};
          if (caption !== undefined && caption !== null) {
            copyOpts.caption = caption;
            copyOpts.parse_mode = options.parseMode || parseMode;
          } else if (captionEntities) {
            copyOpts.caption_entities = captionEntities;
          }
          await bot.telegram.copyMessage(chatId, fromChatId, messageId, copyOpts);
        } else if (text) {
          await bot.telegram.sendMessage(chatId, text, {
            parse_mode: options.parseMode || parseMode,
            disable_web_page_preview: false
          });
        } else {
          throw new Error('Empty broadcast payload');
        }
        delivered = true;
        summary.sent++;
        if (target.targetType === 'channel') summary.channelsSent++;
        else summary.usersSent++;
      } catch (err) {
        const retryAfter = err?.response?.parameters?.retry_after;
        if (retryAfter && attempt < 2) {
          await new Promise(r => setTimeout(r, (retryAfter + 1) * 1000));
          continue;
        }

        const msg = err.message || String(err);
        if (
          target.targetType === 'user' &&
          (msg.includes('bot was blocked') ||
            msg.includes('chat not found') ||
            msg.includes('user is deactivated') ||
            msg.includes('Forbidden'))
        ) {
          deactivateClient(chatId, 'blocked_or_not_found');
          summary.blocked++;
        }
        summary.failed++;
        summary.errors.push({ chatId, error: msg });
        break;
      }
    }

    if (typeof onProgress === 'function' && (i + 1) % 25 === 0) {
      await onProgress(i + 1, recipients.length, summary).catch(() => {});
    }

    if (i < recipients.length - 1 && delayMs > 0) {
      await new Promise(r => setTimeout(r, delayMs));
    }
  }

  recordBroadcast(summary.sent);
  return summary;
}
