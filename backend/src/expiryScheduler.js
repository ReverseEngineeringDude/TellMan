import { Markup } from 'telegraf';
import {
  getClients,
  getBotSettings,
  markExpiryReminderSent,
  deactivateClient
} from './storage.js';

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

/**
 * Scan clients once and send:
 * 1) "Expiring Soon" reminder when VIP pass has <= 2 hours left
 * 2) "VIP Expired" notice shortly after VIP pass expires (within 24h)
 * Guarantees at-most-once delivery per subscription cycle using Firestore-backed reminderState.
 */
export async function runExpiryReminderCheck(bot, options = {}) {
  const settings = getBotSettings();
  if (!settings.expiryRemindersEnabled && !options.force) {
    return { skipped: true, soonSent: 0, expiredSent: 0 };
  }

  const now = options.nowMs || Date.now();
  const starsPrice = parseInt(process.env.STARS_1DAY_PRICE || '50', 10);
  const adminId = process.env.ADMIN_CHAT_ID ? String(process.env.ADMIN_CHAT_ID) : null;
  const clients = getClients(true);

  let soonSent = 0;
  let expiredSent = 0;

  for (const client of clients) {
    if (!client?.id || (adminId && String(client.id) === adminId)) continue;
    const expiresAt = client.subscription?.expiresAt;
    if (!expiresAt) continue;

    const expMs = new Date(expiresAt).getTime();
    if (Number.isNaN(expMs)) continue;

    const diffMs = expMs - now;
    const reminderState = client.reminderState || {};

    // Case 1: Expiring within 2 hours (and still active)
    if (diffMs > 0 && diffMs <= TWO_HOURS_MS) {
      if (reminderState.soonSentForExpiresAt === expiresAt) continue;

      const minsLeft = Math.max(1, Math.round(diffMs / 60000));
      const timeText = minsLeft >= 60
        ? `~${Math.floor(minsLeft / 60)}h ${minsLeft % 60}m`
        : `${minsLeft} minute(s)`;

      try {
        await bot.telegram.sendMessage(
          client.id,
          `<b>Your Premium Pass is Expiring Soon</b>\n\n` +
          `Your unlimited Premium access expires in <b>${timeText}</b>.\n` +
          `Renew now to keep watching without 24-hour limits and retain video saving &amp; forwarding.`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
              [Markup.button.callback(`Extend Premium (${starsPrice} Stars)`, 'action_buy_stars_1day')]
            ])
          }
        );
        markExpiryReminderSent(client.id, 'soon', expiresAt);
        soonSent++;
      } catch (err) {
        const msg = err.message || '';
        if (msg.includes('bot was blocked') || msg.includes('chat not found') || msg.includes('Forbidden')) {
          deactivateClient(client.id, 'blocked_or_not_found');
        }
      }
    }
    // Case 2: Expired within the past 24 hours (avoid spamming very old expired passes)
    else if (diffMs <= 0 && Math.abs(diffMs) <= TWENTY_FOUR_HOURS_MS) {
      if (reminderState.expiredSentForExpiresAt === expiresAt) continue;

      try {
        await bot.telegram.sendMessage(
          client.id,
          `<b>Your Premium Pass Has Expired</b>\n\n` +
          `Your 24-hour unlimited Premium access has ended.\n` +
          `Renew anytime to unlock unlimited videos plus saving and forwarding again:`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
              [Markup.button.callback(`Renew Premium (${starsPrice} Stars)`, 'action_buy_stars_1day')]
            ])
          }
        );
        markExpiryReminderSent(client.id, 'expired', expiresAt);
        expiredSent++;
      } catch (err) {
        const msg = err.message || '';
        if (msg.includes('bot was blocked') || msg.includes('chat not found') || msg.includes('Forbidden')) {
          deactivateClient(client.id, 'blocked_or_not_found');
        }
      }
    }
  }

  if (soonSent > 0 || expiredSent > 0) {
    console.log(`[ExpiryReminders] Sent ${soonSent} expiring-soon and ${expiredSent} expired reminder(s).`);
  }

  return { skipped: false, soonSent, expiredSent };
}

/**
 * Start background interval checking subscription expirations every 10 minutes
 */
export function startExpiryReminderScheduler(bot, intervalMs = 10 * 60 * 1000) {
  const initialTimer = setTimeout(() => {
    runExpiryReminderCheck(bot).catch(err => {
      console.error('[ExpiryReminders] Initial check error:', err.message);
    });
  }, 15000);

  const loopTimer = setInterval(() => {
    runExpiryReminderCheck(bot).catch(err => {
      console.error('[ExpiryReminders] Check error:', err.message);
    });
  }, intervalMs);

  return {
    stop() {
      clearTimeout(initialTimer);
      clearInterval(loopTimer);
    }
  };
}
