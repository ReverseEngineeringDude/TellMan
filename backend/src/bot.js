import { Telegraf, Markup } from 'telegraf';
import {
  registerClient,
  getClients,
  getStats,
  getClient,
  activateSubscription,
  getSubscriptionStatus,
  getSubscriptionStatusAsync,
  canUserAccessVideo,
  canUserAccessVideoAsync,
  incrementFreeVideoUsed,
  loadClientsFromFirestore,
  loadStatsFromFirestore,
  banUser,
  unbanUser,
  isUserBanned,
  getBannedUsers,
  getBotSettings,
  updateBotSettings,
  getRevenueAnalytics
} from './storage.js';
import { getFirestoreStatus } from './firebase.js';
import { sendVideoToClient, broadcastVideo, getVideoConfig, setVideoConfig } from './videoManager.js';
import { broadcastMessageToAll, filterRecipientsBySegment } from './broadcastManager.js';
import { UserRateLimiter } from './rateLimiter.js';
import {
  addChannelVideo,
  getChannelVideos,
  getChannelVideoCount,
  sendRandomVideoToClient,
  broadcastRandomVideo,
  clearChannelVideos
} from './channelManager.js';
import {
  initChannelRegistry,
  getChannels,
  getChannel,
  isChannelApproved,
  registerOrUpdateChannel,
  setChannelStatus,
  removeChannel
} from './channelRegistry.js';

export function createBot(token) {
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN is required to initialize the bot.');
  }

  const bot = new Telegraf(token);
  const adminChatId = process.env.ADMIN_CHAT_ID ? String(process.env.ADMIN_CHAT_ID) : null;
  const configuredChannel = process.env.CHANNEL_ID || process.env.TELEGRAM_CHANNEL;
  const autoSendOnStart = process.env.AUTO_SEND_ON_START === 'true';

  // Initialize Channel Registry with configured default channel
  initChannelRegistry(configuredChannel, 'Collections');

  // Global Error Handler to ensure the bot never crashes
  bot.catch((err, ctx) => {
    console.error(`[BotError] Error for update type ${ctx.updateType}:`, err.message || err);
    try {
      ctx.reply('⚠️ An error occurred processing this request. Please try again.').catch(() => {});
    } catch {}
  });

  // Helper to check if a user is admin
  const isAdmin = (ctx) => {
    if (!adminChatId) return true; // If admin ID is not set, allow sender
    return String(ctx.from?.id) === adminChatId;
  };

  // Main Persistent Keyboard Menu (clean, non-emojified UI)
  const mainKeyboard = Markup.keyboard([
    ['Next Video', 'Get Premium'],
    ['My Account', 'Request'],
    ['Help']
  ]).resize();

  const MAIN_MENU_BUTTON_LABELS = new Set([
    'Next Video', 'Get Premium', 'My Account', 'Request', 'Help',
    '🎲 Random Video', '⭐ 1-Day Pass', '📊 My Stats', '📩 Request', '❓ Help'
  ]);

  // Format remaining cooldown/reset milliseconds as "Xh Ym"
  const formatWaitTime = (ms) => {
    if (!ms || ms <= 0) return 'a moment';
    const totalMinutes = Math.max(1, Math.ceil(ms / 60000));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
    if (hours > 0) return `${hours}h`;
    return `${minutes}m`;
  };

  // Helper to escape HTML characters
  const escapeHtml = (str) => {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  };

  // In-memory conversation state for requests and admin replies
  const userSessions = new Map();
  const rateLimiter = new UserRateLimiter();

  // Middleware: Automatically register non-bot users & enforce User Blocklist
  bot.use(async (ctx, next) => {
    if (ctx.from && !ctx.from.is_bot) {
      registerClient(ctx.from);
      ctx.state.clientRegistered = true;

      if (!isAdmin(ctx) && isUserBanned(ctx.from.id)) {
        if (ctx.updateType === 'pre_checkout_query') {
          await ctx.answerPreCheckoutQuery(false, 'Your account has been restricted by admin.').catch(() => {});
          return;
        }
        if (ctx.updateType === 'callback_query') {
          await ctx.answerCbQuery('⛔ Your account has been blocked by the administrator.', { show_alert: true }).catch(() => {});
          return;
        }
        if (ctx.chat?.type === 'private') {
          await ctx.reply('⛔ <b>Access Denied:</b> Your account has been blocked by the administrator.', { parse_mode: 'HTML' }).catch(() => {});
        }
        return;
      }
    }
    return next();
  });

  // ==========================================
  // CHANNEL AUTO-INDEXING LISTENERS
  // ==========================================

  // Helper to extract video media from any message or channel post
  const extractVideoMedia = (msg) => {
    if (!msg) return null;
    if (msg.video) return { media: msg.video, type: 'video' };
    if (msg.animation) return { media: msg.animation, type: 'animation' };
    if (msg.document && (
      msg.document.mime_type?.startsWith('video/') ||
      msg.document.file_name?.match(/\.(mp4|mov|avi|mkv|webm|m4v)$/i)
    )) {
      return { media: msg.document, type: 'document_video' };
    }
    return null;
  };

  // Index videos ONLY from channels explicitly connected & approved by admin
  bot.on('channel_post', async (ctx) => {
    const post = ctx.channelPost;
    if (!post?.chat) return;

    // Strict Check: ONLY index if channel is explicitly approved by admin
    if (!isChannelApproved(post.chat.id)) {
      console.log(`[ChannelPost] Ignored post from unapproved channel "${post.chat.title || post.chat.id}" (${post.chat.id})`);
      registerOrUpdateChannel({
        id: post.chat.id,
        title: post.chat.title || '',
        username: post.chat.username ? `@${post.chat.username}` : '',
        type: 'channel',
        status: 'pending'
      });
      return;
    }

    const extracted = extractVideoMedia(post);
    if (extracted) {
      const media = extracted.media;
      const result = addChannelVideo({
        fileId: media.file_id,
        fileUniqueId: media.file_unique_id,
        channelId: post.chat.id,
        channelTitle: post.chat.title || '',
        channelUsername: post.chat.username ? `@${post.chat.username}` : '',
        messageId: post.message_id,
        caption: post.caption || '',
        duration: media.duration || 0,
        width: media.width || null,
        height: media.height || null,
        sourceType: 'channel_post'
      });

      console.log(`[ChannelPost] Video (${extracted.type}) indexed from channel "${post.chat.title || post.chat.id}". Total videos in catalog: ${result.total}`);
    }
  });

  bot.on('edited_channel_post', async (ctx) => {
    const post = ctx.channelPost;
    if (!post?.chat || !isChannelApproved(post.chat.id)) return;

    const extracted = extractVideoMedia(post);
    if (extracted) {
      const media = extracted.media;
      addChannelVideo({
        fileId: media.file_id,
        fileUniqueId: media.file_unique_id,
        channelId: post.chat.id,
        channelTitle: post.chat.title || '',
        channelUsername: post.chat.username ? `@${post.chat.username}` : '',
        messageId: post.message_id,
        caption: post.caption || '',
        duration: media.duration || 0,
        sourceType: 'channel_post_edited'
      });
    }
  });

  // Detect when bot is added to a channel or group (Requires Manual Admin Connection)
  bot.on('my_chat_member', async (ctx) => {
    const member = ctx.myChatMember;
    const chat = member?.chat;
    const newStatus = member?.new_chat_member?.status;

    if (!chat) return;

    // Bot removed or left
    if (newStatus === 'kicked' || newStatus === 'left') {
      setChannelStatus(chat.id, 'left');
      console.log(`[ChannelRegistry] Bot was removed from ${chat.type} "${chat.title}" (${chat.id})`);
      if (adminChatId) {
        await bot.telegram.sendMessage(
          adminChatId,
          `🚪 <b>Bot Removed from ${chat.type.toUpperCase()}</b>\n\n` +
          `• <b>Title:</b> ${escapeHtml(chat.title || 'Untitled')}\n` +
          `• <b>ID:</b> <code>${chat.id}</code>`,
          { parse_mode: 'HTML' }
        ).catch(() => {});
      }
      return;
    }

    if (newStatus === 'administrator' || newStatus === 'member') {
      const defaultChannel = configuredChannel;
      const isPreApproved = defaultChannel && String(chat.id) === String(defaultChannel);

      const chRecord = registerOrUpdateChannel({
        id: chat.id,
        title: chat.title || 'Untitled',
        username: chat.username ? `@${chat.username}` : '',
        type: chat.type,
        addedBy: member.from ? { id: member.from.id, name: member.from.first_name } : null,
        status: isPreApproved ? 'active' : 'pending' // Manual approval required for any new channel/group!
      });

      console.log(`[ChannelRegistry] Bot added to ${chat.type} "${chat.title}" (${chat.id}). Status: ${chRecord.status}`);

      if (adminChatId) {
        if (chRecord.status === 'active') {
          await bot.telegram.sendMessage(
            adminChatId,
            `✅ <b>Primary Channel Connected!</b>\n\n` +
            `• <b>Title:</b> <b>${escapeHtml(chat.title)}</b>\n` +
            `• <b>ID:</b> <code>${chat.id}</code>\n` +
            `• <b>Type:</b> <code>${chat.type}</code>\n` +
            `• <b>Status:</b> 🟢 Active (Approved)`,
            { parse_mode: 'HTML' }
          ).catch(() => {});
        } else {
          // Manual connection required!
          await bot.telegram.sendMessage(
            adminChatId,
            `🔔 <b>New ${chat.type.toUpperCase()} Joined — Admin Approval Required</b>\n\n` +
            `• <b>Title:</b> <b>${escapeHtml(chat.title || 'Untitled')}</b>\n` +
            `• <b>ID:</b> <code>${chat.id}</code>\n` +
            `• <b>Type:</b> <code>${chat.type}</code>\n` +
            `• <b>Username:</b> ${chat.username ? `@${chat.username}` : 'Private'}\n` +
            `• <b>Added By:</b> ${member.from?.first_name || 'Unknown'} (ID: <code>${member.from?.id || 'N/A'}</code>)\n` +
            `• <b>Status:</b> ⏳ <b>Pending (Disconnected)</b>\n\n` +
            `⚠️ <i>Auto-connection is DISABLED. Videos will NOT be indexed and groups CANNOT access videos until you manually connect it.</i>`,
            {
              parse_mode: 'HTML',
              ...Markup.inlineKeyboard([
                [
                  Markup.button.callback('✅ Connect Channel', `admin_connect_channel_${chat.id}`),
                  Markup.button.callback('❌ Keep Disconnected', `admin_disconnect_channel_${chat.id}`)
                ],
                [
                  Markup.button.callback('🚪 Make Bot Leave Chat', `admin_leave_channel_${chat.id}`)
                ]
              ])
            }
          ).catch(() => {});
        }
      }
    }
  });

  // ==========================================
  // CLIENT COMMANDS & INTERACTIONS
  // ==========================================

  // Send Telegram Stars Invoice for 1-Day Pass
  const sendStarsInvoice = async (chatId) => {
    const starsPrice = parseInt(process.env.STARS_1DAY_PRICE || '50', 10);
    return await bot.telegram.sendInvoice(chatId, {
      title: '1-Day Premium Video Pass',
      description: '24 hours of unlimited videos, plus permission to save and forward any video without waiting.',
      payload: `sub_1day_${chatId}_${Date.now()}`,
      currency: 'XTR',
      prices: [{ label: '1-Day Premium Pass (24 Hours)', amount: starsPrice }],
      provider_token: '' // Telegram Stars requires an empty provider_token
    });
  };

  // /start command
  bot.command('start', async (ctx) => {
    // Block unapproved groups from using /start
    if (ctx.chat.type === 'group' || ctx.chat.type === 'supergroup') {
      if (!isChannelApproved(ctx.chat.id)) {
        return ctx.reply(
          `<b>Group Not Authorized</b>\n\n` +
          `This group is not approved by the administrator.\n` +
          `Group ID: <code>${ctx.chat.id}</code>\n\n` +
          `<i>Only the administrator can connect this group using /connect_channel.</i>`,
          { parse_mode: 'HTML' }
        );
      }
    }

    const user = ctx.from;
    if (user && !user.is_bot && !ctx.state.clientRegistered) {
      registerClient(user);
    }
    const videoCount = getChannelVideoCount();
    const subStatus = await getSubscriptionStatusAsync(ctx.chat.id);
    const starsPrice = parseInt(process.env.STARS_1DAY_PRICE || '50', 10);
    const freeLimit = parseInt(process.env.FREE_VIDEOS_LIMIT ?? '1', 10);
    const safeName = escapeHtml(user.first_name || 'there');

    const accountStatus = subStatus.isSubscribed
      ? `<b>Premium Active</b> (${subStatus.isAdmin ? 'Admin Access' : `${subStatus.remainingHours}h remaining`})`
      : `<b>Free Plan</b> (${freeLimit} free preview per 24 hours)`;

    const welcomeMsg = subStatus.isSubscribed
      ? `
<b>Welcome back, ${safeName}.</b>

Your <b>Premium Pass</b> is active. You have full, unrestricted access to our library of <b>${videoCount.toLocaleString()}</b> videos.

<b>Account Status:</b> ${accountStatus}

Use the menu below or tap <b>Next Video</b> to start watching right away.
`.trim()
      : `
<b>Welcome, ${safeName}.</b>

Access our curated collection of <b>${videoCount.toLocaleString()}</b> videos directly inside Telegram with fast streaming.

<b>Your Account:</b> ${accountStatus}

<b>Why Upgrade to Premium (${starsPrice} Telegram Stars / 24h):</b>
• Unlimited videos with no 24-hour waiting limit
• Save and forward any video directly to your chats
• Instant activation with zero interruptions

Tap <b>Watch Video</b> below to claim your free preview, or unlock <b>Premium</b> now for full access.
`.trim();

    const inlineButtons = [
      [Markup.button.callback('Watch Video', 'action_random_video')]
    ];

    if (!subStatus.isSubscribed) {
      inlineButtons.push([Markup.button.callback(`Upgrade to Premium (${starsPrice} Stars)`, 'action_buy_stars_1day')]);
    }

    inlineButtons.push([
      Markup.button.callback('My Account', 'action_stats'),
      Markup.button.callback('Request / Support', 'action_request')
    ]);

    await ctx.reply(welcomeMsg, {
      parse_mode: 'HTML',
      ...mainKeyboard
    });

    await ctx.reply('<b>Quick Actions</b>', {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard(inlineButtons)
    });

    // If auto-send on start is configured
    if (autoSendOnStart) {
      await handleRandomVideo(ctx);
    }
  });

  // /random & /video commands with rate limiting, subscription paywall & group authorization
  const handleRandomVideo = async (ctx) => {
    // 0. Per-user Anti-Spam / Rate Limiting (admins bypass)
    if (!isAdmin(ctx)) {
      const cooldownSec = getBotSettings().rateLimitSeconds ?? 3;
      const rl = rateLimiter.check(ctx.from?.id || ctx.chat?.id, 'video', cooldownSec * 1000);
      if (!rl.allowed) {
        return ctx.reply(`Please wait <b>${rl.retryAfterSeconds}s</b> before requesting another video.`, { parse_mode: 'HTML' });
      }
    }

    // 1. Group / Channel authorization check
    if (ctx.chat.type === 'group' || ctx.chat.type === 'supergroup') {
      if (!isChannelApproved(ctx.chat.id)) {
        return ctx.reply(
          `<b>Group Not Authorized</b>\n\n` +
          `This group is not authorized to receive videos.\n` +
          `Group ID: <code>${ctx.chat.id}</code>\n\n` +
          `<i>Only the administrator can connect this group using /connect_channel.</i>`,
          { parse_mode: 'HTML' }
        );
      }
    }

    const access = await canUserAccessVideoAsync(ctx.chat.id);
    const starsPrice = parseInt(process.env.STARS_1DAY_PRICE || '50', 10);

    if (!access.allowed) {
      if (access.reason === 'banned') {
        return ctx.reply('Your account has been restricted by the administrator.');
      }

      const waitText = access.remainingWaitMs > 0
        ? formatWaitTime(access.remainingWaitMs)
        : '24h';

      const paywallMsg = `
<b>Daily Free Limit Reached</b>

You have used your free video preview for this 24-hour window.

<b>How to continue:</b>
• <b>Option 1 — Buy Premium (${starsPrice} Telegram Stars):</b> Get instant unlimited videos for 24 hours, plus permission to save and forward any video.
• <b>Option 2 — Wait 24 Hours:</b> Your free preview limit refreshes automatically in <b>${waitText}</b>.

Upgrade now to keep watching immediately without waiting.
`.trim();

      return ctx.reply(paywallMsg, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback(`Buy Premium Now (${starsPrice} Stars)`, 'action_buy_stars_1day')],
          [
            Markup.button.callback('Premium Benefits', 'action_sub_info'),
            Markup.button.callback('Contact Admin', 'action_request')
          ]
        ])
      });
    }

    const res = await sendRandomVideoToClient(bot, ctx.chat.id);
    if (!res.success) {
      await ctx.reply(`Could not retrieve video: ${res.error}`);
      return;
    }

    if (access.reason === 'free_trial') {
      await incrementFreeVideoUsed(ctx.chat.id);
    }
  };

  bot.command(['random', 'video'], handleRandomVideo);
  bot.hears(['Next Video', '🎲 Random Video'], handleRandomVideo);

  // Callback query: action_random_video (triggered from inline button)
  bot.action('action_random_video', async (ctx) => {
    await ctx.answerCbQuery('Fetching video...');
    await handleRandomVideo(ctx);
  });

  // Plan / Subscribe Commands
  const showSubscriptionPlan = async (ctx) => {
    const subStatus = await getSubscriptionStatusAsync(ctx.chat.id);
    const starsPrice = parseInt(process.env.STARS_1DAY_PRICE || '50', 10);

    if (subStatus.isSubscribed) {
      const expText = subStatus.isAdmin
        ? 'Admin Access'
        : `Active (${subStatus.remainingHours}h remaining — expires ${new Date(subStatus.expiresAt).toLocaleString()})`;

      return ctx.reply(
        `<b>Your Premium Pass</b>\n\n` +
        `• <b>Status:</b> ${expText}\n` +
        `• <b>Benefits:</b> Unlimited videos, saving &amp; forwarding unlocked\n\n` +
        `Need more time? Extend your pass by another 24 hours anytime:`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback(`Extend Premium (+24h for ${starsPrice} Stars)`, 'action_buy_stars_1day')],
            [Markup.button.callback('Watch Video', 'action_random_video')]
          ])
        }
      );
    }

    const freeLimit = parseInt(process.env.FREE_VIDEOS_LIMIT ?? '1', 10);
    const planMsg = `
<b>TellMan Premium Pass (24 Hours)</b>

Upgrade for full, unrestricted access to the entire video catalog.

<b>Free vs. Premium:</b>
• <b>Daily Videos:</b> Free (${freeLimit} per 24h) | <b>Premium: Unlimited</b>
• <b>Save &amp; Forward:</b> Free (Locked) | <b>Premium: Unlocked</b>
• <b>Wait Time:</b> Free (24h reset) | <b>Premium: Instant Access</b>

<b>Price:</b> <code>${starsPrice} Telegram Stars (XTR)</code>
<b>Duration:</b> 24 Hours from activation

Tap below to pay securely using your Telegram Stars balance:
`.trim();

    await ctx.reply(planMsg, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback(`Purchase Premium (${starsPrice} Stars)`, 'action_buy_stars_1day')]
      ])
    });
  };

  bot.command(['plan', 'subscribe', 'sub', 'vip', 'premium'], showSubscriptionPlan);
  bot.hears(['Get Premium', '⭐ 1-Day Pass'], showSubscriptionPlan);
  bot.action('action_sub_info', async (ctx) => {
    await ctx.answerCbQuery();
    await showSubscriptionPlan(ctx);
  });

  // Trigger invoice creation
  bot.action('action_buy_stars_1day', async (ctx) => {
    await ctx.answerCbQuery('Preparing Telegram Stars checkout...');
    try {
      await sendStarsInvoice(ctx.chat.id);
    } catch (err) {
      console.error('[StarsInvoiceError]', err.message);
      await ctx.reply(`Could not create Stars invoice: ${err.message}`);
    }
  });

  // ==========================================
  // TELEGRAM STARS PAYMENT LISTENERS
  // ==========================================

  // Pre-checkout query handler (MUST reply within 10s to approve)
  bot.on('pre_checkout_query', async (ctx) => {
    try {
      // Approve checkout
      await ctx.answerPreCheckoutQuery(true);
      console.log(`[TelegramStars] Pre-checkout approved for user ${ctx.from?.id} (${ctx.from?.first_name})`);
    } catch (err) {
      console.error('[PreCheckoutError]', err.message);
      await ctx.answerPreCheckoutQuery(false, 'Checkout could not be completed. Please try again.');
    }
  });

  // Successful payment handler
  bot.on('successful_payment', async (ctx) => {
    const payment = ctx.message.successful_payment;
    const starsAmount = payment.total_amount;
    const chargeId = payment.telegram_payment_charge_id;

    console.log(`[TelegramStars] Payment confirmed! User ${ctx.chat.id} paid ${starsAmount} XTR (Charge: ${chargeId})`);

    const sub = activateSubscription(ctx.chat.id, {
      plan: '1_day',
      durationMs: 24 * 60 * 60 * 1000,
      starsPaid: starsAmount,
      chargeId: chargeId
    });

    const expiresDateStr = new Date(sub.expiresAt).toLocaleString();

    await ctx.reply(
      `<b>Payment Confirmed</b>\n\n` +
      `Your <b>1-Day Premium Pass</b> is now active.\n` +
      `• <b>Amount Paid:</b> ${starsAmount} Telegram Stars\n` +
      `• <b>Valid Until:</b> ${expiresDateStr}\n` +
      `• <b>Perks Unlocked:</b> Unlimited videos + saving &amp; forwarding\n\n` +
      `Tap below to start watching:`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('Watch Video Now', 'action_random_video')]
        ])
      }
    );

    // Notify admin of sale
    if (adminChatId && String(ctx.chat.id) !== adminChatId) {
      await bot.telegram.sendMessage(
        adminChatId,
        `💰 <b>New Telegram Stars Sale!</b>\n` +
        `• <b>User:</b> ${ctx.from.first_name} (@${ctx.from.username || 'NoUsername'}) [ID: <code>${ctx.chat.id}</code>]\n` +
        `• <b>Amount:</b> ${starsAmount} Stars\n` +
        `• <b>Plan:</b> 1-Day Pass`,
        { parse_mode: 'HTML' }
      ).catch(() => {});
    }
  });

  // ==========================================
  // REQUEST / DOUBT & ADMIN ASSISTANCE SYSTEM
  // ==========================================

  // Prompt the user to enter their request or question
  const handleRequestPrompt = async (ctx) => {
    userSessions.set(ctx.from.id, { state: 'WAITING_REQUEST' });

    const msg = `
<b>Request a Video or Contact Support</b>

Looking for a specific video, need help with Premium payment, or have a question?

Send your message below (text, photo, or video). Your request will be forwarded directly to the administrator.

<i>Tap /cancel anytime to return to the menu.</i>
`.trim();

    await ctx.reply(msg, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('Cancel Request', 'action_cancel_request')]
      ])
    });
  };

  // Forward the submitted request to admin
  const processUserRequest = async (ctx, userMessageText) => {
    if (!isAdmin(ctx)) {
      const rl = rateLimiter.check(ctx.from?.id, 'request', 20 * 1000);
      if (!rl.allowed) {
        userSessions.delete(ctx.from.id);
        return ctx.reply(`Please wait <b>${rl.retryAfterSeconds}s</b> before sending another request.`, { parse_mode: 'HTML', ...mainKeyboard });
      }
    }
    userSessions.delete(ctx.from.id);

    // Confirm to the user
    await ctx.reply(
      `<b>Request Submitted</b>\n\n` +
      `Your message has been delivered to the administrator. We will reply to you here shortly.`,
      {
        parse_mode: 'HTML',
        ...mainKeyboard
      }
    );

    // Send notification to admin
    if (adminChatId) {
      const fromUser = ctx.from;
      const userName = [fromUser.first_name, fromUser.last_name].filter(Boolean).join(' ');
      const userHandle = fromUser.username ? `@${fromUser.username}` : 'No username';

      const adminAlert = `
📩 <b>New User Request / Doubt</b>

👤 <b>From:</b> <b>${escapeHtml(userName)}</b> (${userHandle})
🆔 <b>User ID:</b> <code>${fromUser.id}</code>
🕒 <b>Time:</b> ${new Date().toLocaleString()}

💬 <b>Message:</b>
${escapeHtml(userMessageText || '(Media attached)')}
`.trim();

      try {
        await bot.telegram.sendMessage(adminChatId, adminAlert, {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [
              Markup.button.callback('↩️ Reply to User', `admin_reply_${fromUser.id}`),
              Markup.button.callback('🚫 Ban User', `admin_ban_${fromUser.id}`)
            ]
          ])
        });

        // Forward any media sent with the request
        if (ctx.message && (ctx.message.photo || ctx.message.video || ctx.message.document || ctx.message.voice || ctx.message.audio)) {
          await bot.telegram.forwardMessage(adminChatId, ctx.chat.id, ctx.message.message_id);
        }
      } catch (err) {
        console.error('[AdminNotifyError] Failed to forward request to admin:', err.message);
      }
    }
  };

  // User triggers for Request
  bot.hears(['Request', '📩 Request', 'request'], handleRequestPrompt);
  bot.command(['request', 'ask'], async (ctx) => {
    const text = ctx.message.text.replace(/^\/(request|ask)(@\w+)?\s*/i, '').trim();
    if (!text) {
      return handleRequestPrompt(ctx);
    }
    await processUserRequest(ctx, text);
  });

  bot.action('action_request', async (ctx) => {
    await ctx.answerCbQuery();
    await handleRequestPrompt(ctx);
  });

  bot.action('action_cancel_request', async (ctx) => {
    userSessions.delete(ctx.from?.id);
    await ctx.answerCbQuery('Request cancelled');
    await ctx.reply('❌ Request cancelled.', mainKeyboard);
  });

  // Cancel command
  bot.command('cancel', async (ctx) => {
    if (userSessions.has(ctx.from?.id)) {
      userSessions.delete(ctx.from?.id);
      return ctx.reply('❌ Action cancelled.', mainKeyboard);
    }
    return ctx.reply('ℹ️ No active action to cancel.', mainKeyboard);
  });

  // Admin reply button callback
  bot.action(/^admin_reply_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const targetUserId = ctx.match[1];
    await ctx.answerCbQuery();

    userSessions.set(ctx.from.id, {
      state: 'WAITING_ADMIN_REPLY',
      targetUserId: targetUserId
    });

    await ctx.reply(
      `✍️ <b>Replying to User:</b> <code>${targetUserId}</code>\n\n` +
      `Send your reply below (text, video, photo, or document).\n` +
      `It will be delivered directly to the user.\n\n` +
      `<i>Type /cancel to cancel.</i>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('❌ Cancel Reply', 'admin_cancel_reply')]
        ])
      }
    );
  });

  bot.action('admin_cancel_reply', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    userSessions.delete(ctx.from.id);
    await ctx.answerCbQuery('Reply cancelled');
    await ctx.reply('❌ Admin reply cancelled.');
  });

  // /reply <user_id> <message> command for admin
  bot.command('reply', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');

    const parts = ctx.message.text.split(' ').filter(Boolean);
    const targetUserId = parts[1];
    const replyText = parts.slice(2).join(' ');

    if (!targetUserId || !replyText) {
      return ctx.reply('Usage: <code>/reply &lt;user_id&gt; &lt;message&gt;</code>\nExample: <code>/reply 12345678 Sure, I uploaded the video!</code>', { parse_mode: 'HTML' });
    }

    try {
      await bot.telegram.sendMessage(
        targetUserId,
        `📬 <b>Message from Admin:</b>\n\n${escapeHtml(replyText)}`,
        { parse_mode: 'HTML' }
      );
      await ctx.reply(`✅ Reply sent successfully to user <code>${targetUserId}</code>!`, { parse_mode: 'HTML' });
    } catch (err) {
      await ctx.reply(`⚠️ Failed to deliver reply to user <code>${targetUserId}</code>: ${err.message}`, { parse_mode: 'HTML' });
    }
  });

  // /stats command & button
  const showUserStats = async (ctx) => {
    if (isAdmin(ctx)) {
      if (global.isSyncingStats !== true) {
        await loadClientsFromFirestore();
      }
      const globalStats = getStats();
      const revenue = getRevenueAnalytics();
      const settings = getBotSettings();
      const dbStatus = getFirestoreStatus();
      const videoCount = getChannelVideoCount();
      const allChannels = getChannels();
      const activeChannels = getChannels('active');
      const freeClientsCount = Math.max(0, globalStats.totalClients - globalStats.subscribedClients);

      const dbStatusLine = dbStatus.enabled
        ? `🟢 Cloud Firestore (${escapeHtml(dbStatus.projectId || 'Active')})`
        : `🔴 Local Only (${escapeHtml(dbStatus.error || 'No Firestore credentials')})`;

      const protectLabel = settings.protectFreeVideos
        ? '🔒 Protect Free ON (VIP Can Save)'
        : '🔓 Protect Free OFF (All Can Save)';
      const reminderLabel = settings.expiryRemindersEnabled
        ? '⏰ Expiry Alerts: ON'
        : '🔕 Expiry Alerts: OFF';

      const adminStatsMsg = `
👑 <b>Admin Control & Channel Stats</b>

👥 <b>Total Clients:</b> ${globalStats.totalClients} (${freeClientsCount} Free / ${globalStats.subscribedClients} VIP)
🚫 <b>Blocked Users:</b> ${globalStats.bannedClients || 0}
🟢 <b>Active VIP Subscribers:</b> ${globalStats.subscribedClients}
💰 <b>Stars Revenue:</b> ${revenue.totalStars} XTR (Today: ${revenue.todayStars} | Conv: ${revenue.conversionRate}%)
📡 <b>Connected Channels:</b> ${activeChannels.length} active / ${allChannels.length} total
📼 <b>Channel Videos in Catalog:</b> ${videoCount}
🎥 <b>Total Videos Delivered:</b> ${globalStats.totalVideosSent}
📢 <b>Broadcasts Completed:</b> ${globalStats.broadcastsCount}
🛡️ <b>Free Content Lock:</b> ${settings.protectFreeVideos ? '🔒 Locked for Free / 🔓 VIP Can Save' : '🔓 Disabled'}
🔥 <b>Database:</b> ${dbStatusLine}
`.trim();

      const adminKeyboard = Markup.inlineKeyboard([
        [
          Markup.button.callback('📣 Message All Users', 'admin_prompt_bcast_message'),
          Markup.button.callback('🎲 Broadcast Video', 'admin_prompt_bcast_random')
        ],
        [
          Markup.button.callback('💰 Revenue Analytics', 'admin_revenue'),
          Markup.button.callback('🚫 Ban List', 'admin_ban_list')
        ],
        [
          Markup.button.callback(protectLabel, 'admin_toggle_protect'),
          Markup.button.callback(reminderLabel, 'admin_toggle_reminders')
        ],
        [
          Markup.button.callback('📋 View Clients', 'admin_list_clients'),
          Markup.button.callback('📡 Joined Channels', 'admin_list_channels')
        ],
        [Markup.button.callback('🔄 Sync Firebase DB', 'admin_sync_db')]
      ]);

      return ctx.reply(adminStatsMsg, { parse_mode: 'HTML', ...adminKeyboard });
    }

    const access = await canUserAccessVideoAsync(ctx.chat.id);
    const client = getClient(ctx.chat.id);
    const subStatus = access.status || getSubscriptionStatus(ctx.chat.id);
    const starsPrice = parseInt(process.env.STARS_1DAY_PRICE || '50', 10);

    let subText;
    if (subStatus.isSubscribed) {
      subText = subStatus.isAdmin
        ? 'Active (Admin)'
        : `Premium Active (Expires in ${subStatus.remainingHours}h — saving unlocked)`;
    } else if (access.allowed && access.reason === 'free_trial') {
      subText = `Free Plan (${access.remainingFree} free video(s) remaining)`;
    } else {
      const waitText = access.remainingWaitMs > 0 ? formatWaitTime(access.remainingWaitMs) : '24h';
      subText = `Free Limit Reached (Refreshes in ${waitText})`;
    }

    const userStatsMsg = `
<b>My Account &amp; Watch Summary</b>

• <b>Name:</b> ${escapeHtml(client?.firstName || ctx.from.first_name || 'User')}
• <b>User ID:</b> <code>${ctx.chat.id}</code>
• <b>Plan Status:</b> ${subText}
• <b>Videos Watched:</b> ${client?.videosReceived || 0}
• <b>Member Since:</b> ${client?.firstSeen ? new Date(client.firstSeen).toLocaleDateString() : 'Today'}
`.trim();

    const buttons = [];
    if (!subStatus.isSubscribed) {
      buttons.push([Markup.button.callback(`Upgrade to Premium (${starsPrice} Stars)`, 'action_buy_stars_1day')]);
    }
    buttons.push([Markup.button.callback('Watch Video', 'action_random_video')]);

    await ctx.reply(userStatsMsg, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard(buttons)
    });
  };

  bot.command('stats', showUserStats);
  bot.hears(['My Account', '📊 My Stats'], showUserStats);
  bot.action('action_stats', async (ctx) => {
    await ctx.answerCbQuery();
    await showUserStats(ctx);
  });

  // Admin command: /grant_sub <chat_id> [days]
  bot.command('grant_sub', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');

    const parts = ctx.message.text.split(' ').filter(Boolean);
    const targetChatId = parts[1];
    const days = parseInt(parts[2] || '1', 10);

    if (!targetChatId) {
      return ctx.reply('Usage: <code>/grant_sub &lt;chat_id&gt; [days]</code>\nExample: <code>/grant_sub 1296727385 1</code>', { parse_mode: 'HTML' });
    }

    const durationMs = days * 24 * 60 * 60 * 1000;
    const sub = activateSubscription(targetChatId, {
      plan: `${days}_day_gift`,
      durationMs,
      starsPaid: 0,
      chargeId: 'admin_gift'
    });

    if (!sub) {
      return ctx.reply(`⚠️ User <code>${targetChatId}</code> not found in database. Make sure they have pressed /start once.`, { parse_mode: 'HTML' });
    }

    await ctx.reply(`✅ Granted <b>${days} day(s)</b> VIP subscription to user <code>${targetChatId}</code>! Expires: ${new Date(sub.expiresAt).toLocaleString()}`, { parse_mode: 'HTML' });

    // Notify the user
    await bot.telegram.sendMessage(
      targetChatId,
      `🎁 <b>Congratulations!</b> You have been granted a <b>${days}-Day VIP Pass</b> by an administrator!\n\n` +
      `Valid until: ${new Date(sub.expiresAt).toLocaleString()}\nTap below to start watching:`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🎲 Watch Random Video', 'action_random_video')]
        ])
      }
    ).catch(() => {});
  });

  // /help command
  const showHelp = async (ctx) => {
    let helpMsg = `
<b>How to Use TellMan</b>

/start - Open main menu
/random - Watch a video
/plan - View Premium Pass benefits &amp; pricing
/stats - View your account and subscription status
/request - Request a video or contact support
/cancel - Cancel current action
/help - Show this help guide
`.trim();

    if (isAdmin(ctx)) {
      helpMsg += `\n\n👑 <b>Admin Instructions:</b>
1. <b>Manual Channel Connect:</b> When adding this bot to a channel or group, it starts as Disconnected. Use <code>/channels</code> or <code>/connect_channel &lt;id&gt;</code> to connect it!
2. <b>Reply to Users:</b> Swipe & reply to any user request, or use <code>/reply &lt;user_id&gt; &lt;text&gt;</code>!
3. <b>Commands:</b>
   • /channels - View joined channels/groups details & status
   • /connect_channel &lt;id&gt; - Connect & allow channel/group
   • /disconnect_channel &lt;id&gt; - Disconnect channel/group
   • /leave_channel &lt;id&gt; - Force bot to leave a channel or group
   • /reply &lt;user_id&gt; &lt;message&gt; - Reply directly to user
   • /grant_sub &lt;user_id&gt; [days] - Grant VIP subscription
   • /announce [message] - Send segmented announcement (All / Free / VIP)
   • /revenue - View Stars revenue &amp; payment analytics
   • /ban &lt;user_id&gt; [reason] | /unban &lt;user_id&gt; | /banlist - Manage user blocklist
   • /protect_free [on|off] - Toggle saving restriction on free videos (VIP always saves)
   • /reminders [on|off] - Toggle auto VIP expiry reminders
   • /broadcast_random - Send a random video to all clients
   • /sync_channel &lt;min_id&gt; &lt;max_id&gt; - Scan channel message IDs
   • /clear_channel - Clear catalog`;
    }

    await ctx.reply(helpMsg, { parse_mode: 'HTML' });
  };

  bot.command('help', showHelp);
  bot.hears(['Help', '❓ Help'], showHelp);

  // ==========================================
  // INCOMING MESSAGE LISTENER
  // ==========================================

  bot.on('message', async (ctx, next) => {
    const msg = ctx.message;
    if (!msg) return next();

    // 0. Admin native swipe-to-reply handling
    if (isAdmin(ctx) && msg.reply_to_message) {
      const repliedText = msg.reply_to_message.text || msg.reply_to_message.caption || '';
      const idMatch = repliedText.match(/User ID:\s*<code>?(\d+)<\/code>?/i) || repliedText.match(/User ID:\s*(\d+)/i);
      if (idMatch && idMatch[1]) {
        const targetId = idMatch[1];
        try {
          if (msg.text) {
            await bot.telegram.sendMessage(
              targetId,
              `📬 <b>Message from Admin:</b>\n\n${escapeHtml(msg.text)}`,
              { parse_mode: 'HTML' }
            );
          } else {
            await bot.telegram.copyMessage(targetId, ctx.chat.id, msg.message_id, {
              caption: msg.caption ? `📬 <b>Message from Admin:</b>\n\n${escapeHtml(msg.caption)}` : '📬 <b>Message from Admin</b>',
              parse_mode: 'HTML'
            });
          }
          return ctx.reply(`✅ Response delivered to user <code>${targetId}</code>!`, { parse_mode: 'HTML' });
        } catch (err) {
          return ctx.reply(`⚠️ Could not send reply to user <code>${targetId}</code>: ${err.message}`, { parse_mode: 'HTML' });
        }
      }
    }

    // 1. Admin waiting to reply via inline button
    const adminSession = userSessions.get(ctx.from?.id);
    if (isAdmin(ctx) && adminSession?.state === 'WAITING_ADMIN_REPLY') {
      if (msg.text === '/cancel') {
        userSessions.delete(ctx.from.id);
        return ctx.reply('❌ Admin reply cancelled.');
      }
      const targetId = adminSession.targetUserId;
      userSessions.delete(ctx.from.id);

      try {
        if (msg.text) {
          await bot.telegram.sendMessage(
            targetId,
            `📬 <b>Message from Admin:</b>\n\n${escapeHtml(msg.text)}`,
            { parse_mode: 'HTML' }
          );
        } else {
          await bot.telegram.copyMessage(targetId, ctx.chat.id, msg.message_id, {
            caption: msg.caption ? `📬 <b>Message from Admin:</b>\n\n${escapeHtml(msg.caption)}` : '📬 <b>Message from Admin</b>',
            parse_mode: 'HTML'
          });
        }
        return ctx.reply(`✅ Response delivered to user <code>${targetId}</code>!`, { parse_mode: 'HTML' });
      } catch (err) {
        return ctx.reply(`⚠️ Failed to deliver reply to user <code>${targetId}</code>: ${err.message}`, { parse_mode: 'HTML' });
      }
    }

    // 1b. Admin composing broadcast announcement to all/segmented users
    if (isAdmin(ctx) && adminSession?.state === 'WAITING_ADMIN_BROADCAST') {
      if (msg.text === '/cancel') {
        userSessions.delete(ctx.from.id);
        return ctx.reply('❌ Broadcast cancelled.', mainKeyboard);
      }

      if (msg.text && (msg.text.startsWith('/') || MAIN_MENU_BUTTON_LABELS.has(msg.text))) {
        userSessions.delete(ctx.from.id);
        return next();
      }

      const draft = msg.text
        ? { text: `📢 <b>Announcement</b>\n\n${escapeHtml(msg.text)}` }
        : { fromChatId: ctx.chat.id, messageId: msg.message_id };

      const previewText = msg.text
        ? `\n\n<b>Preview:</b>\n<blockquote>${escapeHtml(msg.text.slice(0, 350))}${msg.text.length > 350 ? '...' : ''}</blockquote>`
        : '\n\n<b>Preview:</b> <i>Media/formatted message ready to copy to users.</i>';

      return showBroadcastSegmentConfirm(ctx, draft, previewText);
    }

    // 2. User waiting to submit request / doubt
    const userSession = userSessions.get(ctx.from?.id);
    if (userSession?.state === 'WAITING_REQUEST') {
      const text = msg.text || msg.caption || '';
      // If user typed a command or tapped a main menu button, exit request mode and let next() handle it
      if (text.startsWith('/') || MAIN_MENU_BUTTON_LABELS.has(text)) {
        userSessions.delete(ctx.from.id);
        return next();
      }
      return processUserRequest(ctx, text);
    }

    // Check if message is a forwarded video from a channel
    const isForwarded = msg.forward_from_chat || msg.forward_origin?.chat;
    const forwardChat = msg.forward_from_chat || msg.forward_origin?.chat;
    const forwardMsgId = msg.forward_from_message_id || msg.forward_origin?.message_id;

    // Check if message contains video or video document
    const extracted = extractVideoMedia(msg);
    if (!extracted) return next();

    const media = extracted.media;

    // 1. Forwarded video from a channel
    if (isForwarded) {
      if (!isAdmin(ctx)) {
        return ctx.reply('🎬 Thanks for the forwarded video!');
      }

      const channelTitle = forwardChat.title || 'Channel';
      const channelId = forwardChat.id;
      const channelUsername = forwardChat.username ? `@${forwardChat.username}` : '';

      const addResult = addChannelVideo({
        fileId: media.file_id,
        fileUniqueId: media.file_unique_id,
        channelId: channelId,
        channelTitle: channelTitle,
        channelUsername: channelUsername,
        messageId: forwardMsgId || null,
        caption: msg.caption || '',
        duration: media.duration || 0,
        width: media.width || null,
        height: media.height || null,
        sourceType: 'forward'
      });

      if (addResult.added) {
        return ctx.reply(
          `✅ <b>Video Indexed from "${channelTitle}"!</b>\n` +
          `• <b>File ID:</b> <code>${media.file_id}</code>\n` +
          `• <b>Total Videos in Catalog:</b> <code>${addResult.total}</code>\n\n` +
          `Clients will now receive this video in their random rotation!`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
              [Markup.button.callback('🎲 Test Random Video Now', 'action_random_video')]
            ])
          }
        );
      } else {
        return ctx.reply(`ℹ️ This video is already in the channel catalog (Total: ${addResult.total}).`);
      }
    }

    // 2. Direct video sent to the bot (by admin)
    if (isAdmin(ctx)) {
      const addResult = addChannelVideo({
        fileId: media.file_id,
        fileUniqueId: media.file_unique_id,
        caption: msg.caption || '🎬 Random Video',
        duration: media.duration || 0,
        width: media.width || null,
        height: media.height || null,
        sourceType: 'admin_upload'
      });

      return ctx.reply(
        `✅ <b>Video Added to Random Catalog!</b>\n` +
        `• <b>Format:</b> ${extracted.type}\n` +
        `• <b>File ID:</b> <code>${media.file_id}</code>\n` +
        `• <b>Duration:</b> ${media.duration || 0}s\n` +
        `• <b>Total Videos in Catalog:</b> <code>${addResult.total}</code>\n\n` +
        `Clients can now get this video randomly!`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('🎲 Test Random Video Now', 'action_random_video')]
          ])
        }
      );
    }

    return next();
  });

  // ==========================================
  // ADMIN COMMANDS
  // ==========================================

  // /broadcast_random: Broadcast random video to all clients
  bot.command(['broadcast_random', 'broadcast'], async (ctx) => {
    if (!isAdmin(ctx)) {
      return ctx.reply('⛔ Only admins can execute broadcasts.');
    }

    const clients = getClients(true);
    if (clients.length === 0) {
      return ctx.reply('⚠️ No registered clients found to broadcast to yet.');
    }

    await ctx.reply(`📢 Initiating random video broadcast to <b>${clients.length}</b> client(s)...`, { parse_mode: 'HTML' });

    const clientIds = clients.map(c => c.id);
    const results = await broadcastRandomVideo(bot, clientIds);

    await ctx.reply(`
✅ <b>Broadcast Completed!</b>
• <b>Total Clients:</b> ${results.total}
• <b>Successfully Delivered:</b> ${results.sent}
• <b>Failed:</b> ${results.failed}
`.trim(), { parse_mode: 'HTML' });
  });

  // Admin inline action: admin_prompt_bcast_random
  bot.action('admin_prompt_bcast_random', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();

    const clients = getClients(true);
    await ctx.reply(`⚠️ Broadcast a random channel video to <b>${clients.length}</b> subscribers?`, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('✅ Yes, Send Random Video', 'admin_confirm_bcast_random')],
        [Markup.button.callback('❌ Cancel', 'admin_cancel')]
      ])
    });
  });

  bot.action('admin_confirm_bcast_random', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery('Broadcasting...');

    const clients = getClients(true);
    const results = await broadcastRandomVideo(bot, clients.map(c => c.id));
    await ctx.reply(`✅ Broadcast sent to ${results.sent} client(s).`);
  });

  // ==========================================
  // ADMIN SEGMENTED ANNOUNCEMENTS
  // ==========================================

  const showBroadcastSegmentConfirm = async (ctx, draft, previewText) => {
    await loadClientsFromFirestore();
    const allRecipients = filterRecipientsBySegment('all');
    const freeRecipients = filterRecipientsBySegment('free');
    const vipRecipients = filterRecipientsBySegment('vip');

    userSessions.set(ctx.from.id, {
      state: 'PENDING_ADMIN_BROADCAST',
      draft
    });

    return ctx.reply(
      `📣 <b>Choose Target Audience &amp; Confirm Broadcast</b>\n\n` +
      `• <b>All Users:</b> ${allRecipients.length}\n` +
      `• <b>Free Users Only:</b> ${freeRecipients.length}\n` +
      `• <b>VIP Users Only:</b> ${vipRecipients.length}` +
      previewText,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback(`📣 Send to ALL (${allRecipients.length})`, 'admin_confirm_bcast_all')],
          [
            Markup.button.callback(`🆓 Free Only (${freeRecipients.length})`, 'admin_confirm_bcast_free'),
            Markup.button.callback(`⭐ VIP Only (${vipRecipients.length})`, 'admin_confirm_bcast_vip')
          ],
          [Markup.button.callback('❌ Cancel', 'admin_cancel_bcast_message')]
        ])
      }
    );
  };

  const promptAdminBroadcastMessage = async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');

    await loadClientsFromFirestore();
    const allRecipients = filterRecipientsBySegment('all');
    const freeRecipients = filterRecipientsBySegment('free');
    const vipRecipients = filterRecipientsBySegment('vip');

    if (allRecipients.length === 0) {
      return ctx.reply('⚠️ No active non-banned users found to message yet.');
    }

    userSessions.set(ctx.from.id, { state: 'WAITING_ADMIN_BROADCAST' });

    return ctx.reply(
      `📣 <b>Send Segmented Announcement / Notice</b>\n\n` +
      `👥 <b>Available Audiences:</b> ${allRecipients.length} Total (${freeRecipients.length} Free / ${vipRecipients.length} VIP)\n\n` +
      `✍️ <b>Send your message below!</b>\n` +
      `<i>Send text (maintenance, giveaway, promo) or any photo/video/document with caption. Next, choose All, Free Only, or VIP Only.</i>\n\n` +
      `<i>Type /cancel anytime to abort.</i>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('❌ Cancel', 'admin_cancel_bcast_message')]
        ])
      }
    );
  };

  bot.command(['announce', 'msgall', 'send_all'], async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Only admins can send announcements.');

    const text = ctx.message.text.replace(/^\/(announce|msgall|send_all)(@\w+)?\s*/i, '').trim();
    if (!text) {
      return promptAdminBroadcastMessage(ctx);
    }

    const previewText = `\n\n<b>Preview:</b>\n<blockquote>${escapeHtml(text.slice(0, 350))}${text.length > 350 ? '...' : ''}</blockquote>`;
    return showBroadcastSegmentConfirm(
      ctx,
      { text: `📢 <b>Announcement</b>\n\n${escapeHtml(text)}` },
      previewText
    );
  });

  bot.action('admin_prompt_bcast_message', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    await promptAdminBroadcastMessage(ctx);
  });

  bot.action('admin_cancel_bcast_message', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    userSessions.delete(ctx.from.id);
    await ctx.answerCbQuery('Cancelled');
    await ctx.reply('❌ Announcement broadcast cancelled.');
  });

  bot.action(/^admin_confirm_bcast_(all|free|vip|message)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');

    const rawSeg = ctx.match[1];
    const segment = rawSeg === 'message' ? 'all' : rawSeg;
    const session = userSessions.get(ctx.from.id);
    if (!session || session.state !== 'PENDING_ADMIN_BROADCAST' || !session.draft) {
      await ctx.answerCbQuery('Draft expired');
      return ctx.reply('⚠️ Broadcast draft expired. Use /announce or tap 📣 Message All Users to start again.');
    }

    const draft = session.draft;
    userSessions.delete(ctx.from.id);
    await ctx.answerCbQuery(`Sending to ${segment.toUpperCase()}...`);

    const segmentLabel = segment === 'vip' ? 'VIP Users' : (segment === 'free' ? 'Free Users' : 'All Active Users');
    const statusMsg = await ctx.reply(`📣 Sending announcement to <b>${segmentLabel}</b>...`, { parse_mode: 'HTML' });

    const summary = await broadcastMessageToAll(bot, draft, {
      segment,
      onProgress: async (done, total, partial) => {
        await bot.telegram.editMessageText(
          ctx.chat.id,
          statusMsg.message_id,
          undefined,
          `📣 Sending to ${segmentLabel}... (${done}/${total}) • Delivered: ${partial.sent}`
        ).catch(() => {});
      }
    });

    await ctx.reply(
      `✅ <b>Announcement Broadcast Completed!</b>\n\n` +
      `• <b>Audience Segment:</b> ${segmentLabel}\n` +
      `• <b>Total Targeted:</b> ${summary.total}\n` +
      `• <b>Successfully Delivered:</b> ${summary.sent}\n` +
      `• <b>Blocked / Deactivated:</b> ${summary.blocked}\n` +
      `• <b>Other Failures:</b> ${Math.max(0, summary.failed - summary.blocked)}`,
      { parse_mode: 'HTML' }
    );
  });

  // ==========================================
  // ADMIN REVENUE, BLOCKLIST & PROTECTION TOOLS
  // ==========================================

  const showRevenueAnalytics = async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');
    const rev = getRevenueAnalytics();

    let msg = `
💰 <b>Revenue &amp; Payment Analytics</b>

⭐ <b>All-Time Stars Earned:</b> <code>${rev.totalStars} XTR</code>
📅 <b>Today (24h):</b> <code>${rev.todayStars} XTR</code>
📆 <b>Last 7 Days:</b> <code>${rev.weekStars} XTR</code>
🗓️ <b>Last 30 Days:</b> <code>${rev.monthStars} XTR</code>

📊 <b>Conversions &amp; Orders:</b>
• <b>Paid Orders:</b> ${rev.paidTransactions} (${rev.giftTransactions} admin gifts)
• <b>Unique Paid Buyers:</b> ${rev.paidBuyersCount} / ${rev.totalClients} users
• <b>Conversion Rate:</b> <code>${rev.conversionRate}%</code>
• <b>Currently Active VIPs:</b> ${rev.activeVipCount}
`.trim();

    if (rev.topBuyers.length > 0) {
      msg += `\n\n🏆 <b>Top Supporters:</b>\n`;
      rev.topBuyers.forEach((b, idx) => {
        const name = escapeHtml(b.firstName || b.chatId);
        const handle = b.username ? ` (${escapeHtml(b.username)})` : '';
        msg += `${idx + 1}. <b>${name}</b>${handle} — <code>${b.totalStars} XTR</code> (${b.purchases}x)\n`;
      });
    }

    await ctx.reply(msg, { parse_mode: 'HTML' });
  };

  bot.command(['revenue', 'analytics', 'earnings'], showRevenueAnalytics);
  bot.action('admin_revenue', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    await showRevenueAnalytics(ctx);
  });

  const showBanList = async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');
    const banned = getBannedUsers();
    if (banned.length === 0) {
      return ctx.reply('✅ <b>User Blocklist is empty.</b>\n\nUse <code>/ban &lt;user_id&gt; [reason]</code> to block a user.', { parse_mode: 'HTML' });
    }

    let text = `🚫 <b>Blocked Users (${banned.length}):</b>\n\n`;
    const buttons = [];
    banned.slice(0, 20).forEach((u, i) => {
      const name = escapeHtml(u.firstName || 'User');
      const handle = u.username ? ` (${escapeHtml(u.username)})` : '';
      text += `${i + 1}. <b>${name}</b>${handle} — <code>${u.id}</code>\n   <i>Reason: ${escapeHtml(u.banReason || 'Blocked by admin')}</i>\n`;
      buttons.push([Markup.button.callback(`✅ Unban ${name.slice(0, 14)} (${u.id})`, `admin_unban_${u.id}`)]);
    });

    await ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) });
  };

  bot.command(['banlist', 'banned', 'blocklist'], showBanList);
  bot.action('admin_ban_list', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    await showBanList(ctx);
  });

  bot.command('ban', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');
    const parts = ctx.message.text.split(' ').filter(Boolean);
    const targetId = parts[1];
    const reason = parts.slice(2).join(' ') || 'Blocked by admin';

    if (!targetId) {
      return ctx.reply('Usage: <code>/ban &lt;user_id&gt; [reason]</code>', { parse_mode: 'HTML' });
    }
    if (adminChatId && String(targetId) === adminChatId) {
      return ctx.reply('⚠️ You cannot ban the admin account.');
    }

    const user = banUser(targetId, reason);
    return ctx.reply(
      `🚫 User <b>${escapeHtml(user.firstName || targetId)}</b> (<code>${targetId}</code>) has been blocked.\n` +
      `Reason: <i>${escapeHtml(reason)}</i>`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('unban', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');
    const parts = ctx.message.text.split(' ').filter(Boolean);
    const targetId = parts[1];

    if (!targetId) {
      return ctx.reply('Usage: <code>/unban &lt;user_id&gt;</code>', { parse_mode: 'HTML' });
    }

    const user = unbanUser(targetId);
    if (!user) {
      return ctx.reply(`⚠️ User <code>${targetId}</code> was not found in database.`, { parse_mode: 'HTML' });
    }

    return ctx.reply(`✅ User <b>${escapeHtml(user.firstName || targetId)}</b> (<code>${targetId}</code>) has been unbanned!`, { parse_mode: 'HTML' });
  });

  bot.action(/^admin_ban_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const targetId = ctx.match[1];
    if (adminChatId && String(targetId) === adminChatId) {
      return ctx.answerCbQuery('Cannot ban admin');
    }
    const user = banUser(targetId, 'Blocked from user request');
    await ctx.answerCbQuery('User banned');
    await ctx.reply(`🚫 User <b>${escapeHtml(user.firstName || targetId)}</b> (<code>${targetId}</code>) has been added to the blocklist.`, { parse_mode: 'HTML' });
  });

  bot.action(/^admin_unban_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const targetId = ctx.match[1];
    const user = unbanUser(targetId);
    await ctx.answerCbQuery('User unbanned');
    await ctx.reply(`✅ User <b>${escapeHtml(user?.firstName || targetId)}</b> (<code>${targetId}</code>) has been unbanned!`, { parse_mode: 'HTML' });
  });

  bot.command('protect_free', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');
    const arg = ctx.message.text.split(' ').filter(Boolean)[1]?.toLowerCase();
    const current = getBotSettings().protectFreeVideos;
    const nextVal = arg === 'on' ? true : (arg === 'off' ? false : !current);

    updateBotSettings({ protectFreeVideos: nextVal });
    return ctx.reply(
      nextVal
        ? '🔒 <b>Free Content Protection: ON</b>\nFree users CANNOT forward/save videos.\n🔓 <b>VIP / Subscribed users CAN save videos!</b>'
        : '🔓 <b>Free Content Protection: OFF</b>\nAll users (free & VIP) can save/forward videos.',
      { parse_mode: 'HTML' }
    );
  });

  bot.action('admin_toggle_protect', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const current = getBotSettings().protectFreeVideos;
    const nextVal = !current;
    updateBotSettings({ protectFreeVideos: nextVal });
    await ctx.answerCbQuery(nextVal ? 'Free Protection ON (VIP can save)' : 'Free Protection OFF');
    await ctx.reply(
      nextVal
        ? '🔒 <b>Free Content Protection: ON</b>\nFree users cannot save/forward videos, while <b>VIP users can save videos</b>.'
        : '🔓 <b>Free Content Protection: OFF</b>\nAll users can now save videos.',
      { parse_mode: 'HTML' }
    );
  });

  bot.command('reminders', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');
    const arg = ctx.message.text.split(' ').filter(Boolean)[1]?.toLowerCase();
    const current = getBotSettings().expiryRemindersEnabled;
    const nextVal = arg === 'on' ? true : (arg === 'off' ? false : !current);
    updateBotSettings({ expiryRemindersEnabled: nextVal });
    return ctx.reply(
      nextVal
        ? '⏰ <b>Auto Expiry Reminders: ON</b>\nVIP users will receive alerts ~2 hours before expiry and upon expiration.'
        : '🔕 <b>Auto Expiry Reminders: OFF</b>',
      { parse_mode: 'HTML' }
    );
  });

  bot.action('admin_toggle_reminders', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const current = getBotSettings().expiryRemindersEnabled;
    const nextVal = !current;
    updateBotSettings({ expiryRemindersEnabled: nextVal });
    await ctx.answerCbQuery(nextVal ? 'Expiry Reminders ON' : 'Expiry Reminders OFF');
    await ctx.reply(
      nextVal
        ? '⏰ <b>Auto Expiry Reminders: ON</b>'
        : '🔕 <b>Auto Expiry Reminders: OFF</b>',
      { parse_mode: 'HTML' }
    );
  });

  // /sync_channel <min_id> <max_id>: Scan a range of message IDs in the channel
  bot.command('sync_channel', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only command.');

    const parts = ctx.message.text.split(' ').filter(Boolean);
    const minId = parseInt(parts[1], 10);
    const maxId = parseInt(parts[2], 10);
    const channel = configuredChannel;

    if (!channel) {
      return ctx.reply('⚠️ Please set CHANNEL_ID in your .env file first (e.g. @your_channel).');
    }

    if (isNaN(minId) || isNaN(maxId) || minId > maxId) {
      return ctx.reply('Usage: <code>/sync_channel &lt;min_message_id&gt; &lt;max_message_id&gt;</code>\nExample: <code>/sync_channel 1 50</code>', { parse_mode: 'HTML' });
    }

    const count = maxId - minId + 1;
    if (count > 200) {
      return ctx.reply('⚠️ Please scan in batches of 200 messages or fewer to avoid Telegram rate limits.');
    }

    await ctx.reply(`🔍 Scanning channel messages ${minId} to ${maxId}...`);

    let indexed = 0;
    for (let msgId = minId; msgId <= maxId; msgId++) {
      try {
        // Attempt to copy message to test if valid message
        // Telegraf forward/copy will verify message existence
        const copyResult = await bot.telegram.copyMessage(ctx.chat.id, channel, msgId);
        if (copyResult) {
          // If message arrived and has video or is valid, index it
          addChannelVideo({
            channelId: channel,
            messageId: msgId,
            sourceType: 'scan'
          });
          indexed++;
        }
      } catch (err) {
        // message does not exist or not accessible
      }
      await new Promise(r => setTimeout(r, 80)); // Rate limit safeguard
    }

    await ctx.reply(`✅ Channel scan complete! Indexed <b>${indexed}</b> new items. Total catalog: <b>${getChannelVideoCount()}</b>`, { parse_mode: 'HTML' });
  });

  // /add_link <t.me link>: Information on channel links
  bot.command('add_link', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');

    return ctx.reply(
      `⚠️ <b>Channel Link Notice:</b>\n\n` +
      `Your channel has <i>"Restrict saving content"</i> (Content Protection) enabled.\n` +
      `Because of this, Telegram replaces post links with a redirect link rather than sending the actual video file.\n\n` +
      `🎬 <b>How to send real playable videos instead:</b>\n` +
      `1. <b>Send Video File:</b> Send or drag-and-drop any video file directly to this chat with the bot. The bot will save the video file and clients will receive the real video player!\n` +
      `2. <b>Post to Channel:</b> Post any video into your channel — because the bot is an admin in your channel, it captures the real video file on upload!\n` +
      `3. <b>Disable Content Protection:</b> In your channel settings ➔ <i>Channel Type</i> ➔ turn off <i>"Restrict saving content"</i>.`,
      { parse_mode: 'HTML' }
    );
  });

  // /clear_channel
  bot.command('clear_channel', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');
    clearChannelVideos();
    return ctx.reply('🗑️ Channel video catalog has been cleared.');
  });

  // Admin list clients (sorted by most recently seen, showing Free vs VIP status)
  bot.action('admin_list_clients', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    await loadClientsFromFirestore();

    const clients = getClients(false).sort((a, b) => {
      const tA = a.lastSeen ? new Date(a.lastSeen).getTime() : 0;
      const tB = b.lastSeen ? new Date(b.lastSeen).getTime() : 0;
      return tB - tA;
    });
    if (clients.length === 0) return ctx.reply('No registered clients yet.');

    const now = Date.now();
    let text = `📋 <b>Clients (${clients.length}):</b>\n\n`;
    clients.slice(0, 30).forEach((c, i) => {
      const isVip = c.subscription?.expiresAt && new Date(c.subscription.expiresAt).getTime() > now;
      const badge = isVip ? '⭐ VIP' : '🆓 Free';
      const safeName = escapeHtml(c.firstName || 'User');
      const safeUser = c.username ? ` (${escapeHtml(c.username)})` : '';
      text += `${i + 1}. ${badge} <b>${safeName}</b>${safeUser} - ID: <code>${c.id}</code> (Videos: ${c.videosReceived || 0})\n`;
    });
    if (clients.length > 30) {
      text += `\n<i>...and ${clients.length - 30} more clients.</i>`;
    }
    await ctx.reply(text, { parse_mode: 'HTML' });
  });

  bot.action('admin_sync_db', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery('Syncing with Cloud Firestore...');
    await loadClientsFromFirestore();
    await loadStatsFromFirestore();
    const stats = getStats();
    const dbStatus = getFirestoreStatus();
    await ctx.reply(
      `🔄 <b>Database Sync Complete</b>\n\n` +
      `• <b>Provider:</b> ${escapeHtml(dbStatus.provider)}\n` +
      `• <b>Total Clients:</b> ${stats.totalClients}\n` +
      `• <b>Active VIP Subscribers:</b> ${stats.subscribedClients}\n` +
      `• <b>Total Videos Sent:</b> ${stats.totalVideosSent}` +
      (dbStatus.error ? `\n⚠️ <b>Warning:</b> <code>${escapeHtml(dbStatus.error)}</code>` : ''),
      { parse_mode: 'HTML' }
    );
  });

  bot.action('admin_cancel', async (ctx) => {
    await ctx.answerCbQuery('Cancelled');
    await ctx.reply('❌ Action cancelled.');
  });

  // ==========================================
  // ADMIN CHANNEL MANAGEMENT
  // ==========================================

  // List joined channels & groups for admin with interactive buttons
  const showJoinedChannels = async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');

    const channels = getChannels();
    if (channels.length === 0) {
      return ctx.reply('📡 <b>No channels or groups registered yet.</b>\n\nAdd the bot to your channel as Admin and use /connect_channel to connect it.', { parse_mode: 'HTML' });
    }

    let text = `📡 <b>Joined Channels & Groups (${channels.length})</b>\n\n`;
    const inlineButtons = [];

    channels.forEach((c, index) => {
      const isApproved = c.status === 'active';
      const statusIcon = isApproved ? '🟢 Connected (Active)' : (c.status === 'pending' ? '⏳ Pending Approval' : '⚪ Disconnected');
      const usernameText = c.username ? `@${c.username.replace(/^@/, '')}` : 'Private';

      text += `${index + 1}. <b>${escapeHtml(c.title)}</b> [<code>${c.type || 'channel'}</code>]\n`;
      text += `   • <b>ID:</b> <code>${c.id}</code>\n`;
      text += `   • <b>Username:</b> ${usernameText}\n`;
      text += `   • <b>Status:</b> ${statusIcon}\n`;
      text += `   • <b>Catalog Videos:</b> ${c.videosCount || 0}\n`;
      text += `   • <b>Added:</b> ${c.addedAt ? new Date(c.addedAt).toLocaleDateString() : 'N/A'}\n\n`;

      const btnRow = [];
      const shortTitle = (c.title || 'Chat').slice(0, 12);
      if (!isApproved) {
        btnRow.push(Markup.button.callback(`✅ Connect: ${shortTitle}`, `admin_connect_channel_${c.id}`));
      } else {
        btnRow.push(Markup.button.callback(`⏸️ Disconnect: ${shortTitle}`, `admin_disconnect_channel_${c.id}`));
      }
      btnRow.push(Markup.button.callback(`🚪 Leave`, `admin_leave_channel_${c.id}`));
      inlineButtons.push(btnRow);
    });

    text += `⚙️ <b>Admin Commands:</b>\n` +
      `• <code>/connect_channel &lt;id&gt;</code> - Connect & allow\n` +
      `• <code>/disconnect_channel &lt;id&gt;</code> - Disconnect\n` +
      `• <code>/leave_channel &lt;id&gt;</code> - Force bot to leave chat`;

    inlineButtons.push([Markup.button.callback('🔄 Refresh Channel List', 'admin_list_channels')]);

    await ctx.reply(text, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard(inlineButtons)
    });
  };

  bot.command(['channels', 'channel_list', 'manage_channels'], showJoinedChannels);

  bot.action('admin_list_channels', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    await showJoinedChannels(ctx);
  });

  bot.action(/^admin_connect_channel_(-?\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const targetChannelId = ctx.match[1];
    await ctx.answerCbQuery('Connecting channel...');

    const ch = setChannelStatus(targetChannelId, 'active');
    await ctx.reply(
      `✅ <b>Channel Connected!</b>\n\n` +
      `• <b>Title:</b> <b>${escapeHtml(ch?.title || 'Channel')}</b>\n` +
      `• <b>ID:</b> <code>${targetChannelId}</code>\n` +
      `• <b>Status:</b> 🟢 Active (Approved)\n\n` +
      `Videos from this channel will now be indexed and groups are authorized to receive videos!`,
      { parse_mode: 'HTML' }
    );
  });

  bot.action(/^admin_disconnect_channel_(-?\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const targetChannelId = ctx.match[1];
    await ctx.answerCbQuery('Disconnecting channel...');

    const ch = setChannelStatus(targetChannelId, 'disconnected');
    await ctx.reply(
      `⏸️ <b>Channel Disconnected</b>\n\n` +
      `• <b>Title:</b> <b>${escapeHtml(ch?.title || 'Channel')}</b>\n` +
      `• <b>ID:</b> <code>${targetChannelId}</code>\n` +
      `• <b>Status:</b> ⚪ Disconnected\n\n` +
      `Videos from this channel will no longer be indexed or served to groups.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.action(/^admin_leave_channel_(-?\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const targetChannelId = ctx.match[1];
    await ctx.answerCbQuery('Leaving chat...');

    try {
      await bot.telegram.leaveChat(targetChannelId);
      setChannelStatus(targetChannelId, 'left');
      await ctx.reply(`🚪 Bot has left chat <code>${targetChannelId}</code>.`, { parse_mode: 'HTML' });
    } catch (err) {
      await ctx.reply(`⚠️ Could not leave chat <code>${targetChannelId}</code>: ${err.message}`, { parse_mode: 'HTML' });
    }
  });

  bot.command(['connect_channel', 'connect'], async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');
    const parts = ctx.message.text.split(' ').filter(Boolean);
    const targetId = parts[1];

    if (!targetId) {
      return ctx.reply('Usage: <code>/connect_channel &lt;channel_id&gt;</code>\nExample: <code>/connect_channel -1003865751619</code>', { parse_mode: 'HTML' });
    }

    const ch = setChannelStatus(targetId, 'active');
    await ctx.reply(`✅ Channel <b>${escapeHtml(ch?.title || targetId)}</b> (<code>${targetId}</code>) is now CONNECTED and active!`, { parse_mode: 'HTML' });
  });

  bot.command(['disconnect_channel', 'disconnect'], async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');
    const parts = ctx.message.text.split(' ').filter(Boolean);
    const targetId = parts[1];

    if (!targetId) {
      return ctx.reply('Usage: <code>/disconnect_channel &lt;channel_id&gt;</code>\nExample: <code>/disconnect_channel -1003865751619</code>', { parse_mode: 'HTML' });
    }

    const ch = setChannelStatus(targetId, 'disconnected');
    await ctx.reply(`⏸️ Channel <b>${escapeHtml(ch?.title || targetId)}</b> (<code>${targetId}</code>) is now DISCONNECTED.`, { parse_mode: 'HTML' });
  });

  bot.command(['leave_channel', 'leave'], async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only.');
    const parts = ctx.message.text.split(' ').filter(Boolean);
    const targetId = parts[1];

    if (!targetId) {
      return ctx.reply('Usage: <code>/leave_channel &lt;channel_id&gt;</code>\nExample: <code>/leave_channel -1003865751619</code>', { parse_mode: 'HTML' });
    }

    try {
      await bot.telegram.leaveChat(targetId);
      setChannelStatus(targetId, 'left');
      await ctx.reply(`🚪 Bot has successfully left chat <code>${targetId}</code>.`, { parse_mode: 'HTML' });
    } catch (err) {
      await ctx.reply(`⚠️ Failed to leave chat <code>${targetId}</code>: ${err.message}`, { parse_mode: 'HTML' });
    }
  });

  return bot;
}
