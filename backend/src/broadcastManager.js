import { getClients, deactivateClient, recordBroadcast, loadClientsFromFirestore } from './storage.js';

/**
 * Filter active non-banned clients by audience segment: 'all' | 'free' | 'vip'
 */
export function filterRecipientsBySegment(segment = 'all', includeAdmin = false) {
  const clients = getClients(true);
  const adminId = process.env.ADMIN_CHAT_ID ? String(process.env.ADMIN_CHAT_ID) : null;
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
 * Broadcast a custom announcement (text or copied Telegram message with media) to segmented active clients.
 * Handles 429 flood-control retries and marks blocked/unreachable users inactive.
 */
export async function broadcastMessageToAll(bot, payload, options = {}) {
  const {
    text = null,
    fromChatId = null,
    messageId = null,
    caption = null,
    delayMs = 45,
    onProgress = null
  } = payload || {};

  const segment = ['all', 'free', 'vip'].includes(options.segment) ? options.segment : 'all';

  // Ensure cloud clients are synced before compiling recipient list
  await loadClientsFromFirestore();

  const recipients = filterRecipientsBySegment(segment, Boolean(options.includeAdmin));

  const summary = {
    segment,
    total: recipients.length,
    sent: 0,
    failed: 0,
    blocked: 0,
    errors: []
  };

  for (let i = 0; i < recipients.length; i++) {
    const client = recipients[i];
    const chatId = client.id;

    let delivered = false;
    let attempt = 0;
    while (!delivered && attempt < 2) {
      attempt++;
      try {
        if (fromChatId && messageId) {
          await bot.telegram.copyMessage(chatId, fromChatId, messageId, {
            ...(caption !== null && caption !== undefined ? { caption } : {})
          });
        } else if (text) {
          await bot.telegram.sendMessage(chatId, text, {
            parse_mode: options.parseMode || 'HTML',
            disable_web_page_preview: false
          });
        } else {
          throw new Error('Empty broadcast payload');
        }
        delivered = true;
        summary.sent++;
      } catch (err) {
        const retryAfter = err?.response?.parameters?.retry_after;
        if (retryAfter && attempt < 2) {
          await new Promise(r => setTimeout(r, (retryAfter + 1) * 1000));
          continue;
        }

        const msg = err.message || String(err);
        if (
          msg.includes('bot was blocked') ||
          msg.includes('chat not found') ||
          msg.includes('user is deactivated') ||
          msg.includes('Forbidden')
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
