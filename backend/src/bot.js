import { Telegraf, Markup } from 'telegraf';
import {
  registerClient,
  getClients,
  getStats,
  getClient,
  findClientByIdentifier,
  getClientPaymentSummary,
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
  getAdminChatId,
  getConfiguredChannelId,
  getAutoSendOnStart,
  getStarsPrice,
  getFreeVideosLimit,
  getRevenueAnalytics,
  getAdRewardStatus,
  consumeBonusVideo,
  getUserVideoAllowanceAsync,
  consumeUserVideoAllowance
} from './storage.js';
import {
  loadCollectionsFromFirestore,
  createCollection,
  addVideoToCollection,
  getCollectionByCode,
  listCollections,
  getCollectionCount,
  setCollectionActive,
  setCollectionAccessMode,
  deleteCollection,
  validateCollectionAccess,
  sendCollectionToUser,
  generateSecretCode,
  normalizeCollectionCode,
  isValidCollectionCode
} from './collectionManager.js';
import {
  extractLinksFromText,
  extractLinksFromTextDocument,
  isTextLinksDocument,
  startBulkLinksUploadJob,
  getActiveUploadJobs,
  cancelUploadJob
} from './collectionUploader.js';
import { getFirestoreStatus } from './firebase.js';
import { sendVideoToClient, broadcastVideo, getVideoConfig, setVideoConfig } from './videoManager.js';
import { broadcastMessageToAll, filterRecipientsBySegment, resolveBroadcastTargets } from './broadcastManager.js';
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
  getConnectedChannelsAndGroups,
  getChannel,
  isChannelApproved,
  registerOrUpdateChannel,
  updateChannelMetadata,
  setChannelStatus,
  removeChannel
} from './channelRegistry.js';

export function createBot(token) {
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN is required to initialize the bot.');
  }

  const bot = new Telegraf(token);

  // Initialize Channel Registry with live Firestore-backed default channel
  initChannelRegistry(getConfiguredChannelId(), 'Collections');

  // Global Error Handler to ensure the bot never crashes
  bot.catch((err, ctx) => {
    console.error(`[BotError] Error for update type ${ctx.updateType}:`, err.message || err);
    try {
      ctx.reply('⚠️ An error occurred processing this request. Please try again.').catch(() => {});
    } catch {}
  });

  // Helper to check if a user is admin (always reads live Firestore setting!)
  const isAdmin = (ctx) => {
    const adminId = getAdminChatId();
    if (!adminId) return true; // If admin ID is not set, allow sender
    return String(ctx.from?.id) === adminId;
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

    if (!chat || chat.type === 'private') return;
    const adminChatId = getAdminChatId();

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
      const defaultChannel = getConfiguredChannelId();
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

  // Send Telegram Stars Invoice for 1-Day Pass (live Firestore price)
  const sendStarsInvoice = async (chatId) => {
    const starsPrice = getStarsPrice();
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

    // Deep-link support: https://t.me/<bot>?start=col_<SECRET_CODE>
    const startPayload = String(ctx.startPayload || '').trim();
    if (startPayload.toLowerCase().startsWith('col_')) {
      const deepCode = startPayload.slice(4).trim();
      if (deepCode) {
        return handleCollectionRedeem(ctx, deepCode);
      }
    }

    const videoCount = getChannelVideoCount();
    const subStatus = await getSubscriptionStatusAsync(ctx.chat.id);
    const starsPrice = getStarsPrice();
    const freeLimit = getFreeVideosLimit();
    const safeName = escapeHtml(user.first_name || 'there');

    const accountStatus = subStatus.isSubscribed
      ? `<b>Premium Active</b> (${subStatus.isAdmin ? 'Admin Access' : `${subStatus.remainingHours}h remaining`})`
      : `<b>Free Plan</b> (${freeLimit} free video${freeLimit === 1 ? '' : 's'} per day, resets at 12:00 AM)`;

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
      const adStatus = getAdRewardStatus(ctx.chat.id);
      if (ctx.chat.type === 'private' && adStatus.enabled && adStatus.miniAppUrl.startsWith('https://')) {
        inlineButtons.push([
          Markup.button.webApp(`Watch Ad (+${adStatus.bonusVideosPerAd} Free Videos)`, `${adStatus.miniAppUrl}/reward`)
        ]);
      }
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

    // If auto-send on start is configured in Firestore
    if (getAutoSendOnStart()) {
      await handleRandomVideo(ctx);
    }
  });

  // ==========================================
  // SECRET CODE COLLECTIONS (/collection <CODE>)
  // ==========================================

  const handleCollectionRedeem = async (ctx, rawCode) => {
    // 1. Private chat only (keeps secret codes private and prevents group spam)
    if (ctx.chat.type !== 'private') {
      return ctx.reply('Please open the bot in a private chat and send <code>/collection CODE</code> there.', { parse_mode: 'HTML' });
    }

    const code = normalizeCollectionCode(rawCode);
    if (!code) {
      return ctx.reply('Usage: <code>/collection &lt;SECRET_CODE&gt;</code>\nExample: <code>/collection SUMMER2027</code>', { parse_mode: 'HTML' });
    }

    // 2. Anti-brute-force rate limit (admins bypass)
    if (!isAdmin(ctx)) {
      const rl = rateLimiter.check(ctx.from?.id || ctx.chat?.id, 'collection', 5000);
      if (!rl.allowed) {
        return ctx.reply(`Please wait <b>${rl.retryAfterSeconds}s</b> before trying another code.`, { parse_mode: 'HTML' });
      }
    }

    // 3. Validate code exists, is active, non-empty, not expired, and under maxClaims
    const validation = validateCollectionAccess(code);
    if (!validation.ok) {
      return ctx.reply(`<b>${escapeHtml(validation.error)}</b>`, { parse_mode: 'HTML' });
    }
    const collection = validation.collection;
    const totalVideos = (collection.videos || []).filter(v => Boolean(v.fileId)).length;

    // 4. Evaluate user allowance (VIP = full collection, Free = capped to daily free limit + bonus)
    const allowance = await getUserVideoAllowanceAsync(ctx.chat.id);
    if (allowance.reason === 'banned') {
      return ctx.reply('Your account has been restricted by the administrator.');
    }

    const starsPrice = getStarsPrice();
    const adStatus = allowance.adStatus || getAdRewardStatus(ctx.chat.id);
    const canShowWebApp = adStatus.enabled && adStatus.miniAppUrl.startsWith('https://');

    if (collection.accessMode === 'vip' && !allowance.isSubscribed) {
      return ctx.reply(
        `<b>Premium Collection Locked</b>\n\n` +
        `• <b>Collection:</b> ${escapeHtml(collection.title)}\n` +
        `• <b>Videos Inside:</b> ${totalVideos}\n\n` +
        `This collection is exclusive to <b>Premium Pass</b> members. Upgrade now for instant full access plus saving &amp; forwarding.`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback(`Buy Premium (${starsPrice} Stars)`, 'action_buy_stars_1day')]
          ])
        }
      );
    }

    // Free user with 0 allowance left — send NO videos and show exact locked count + upgrade/ad options
    if (!allowance.isSubscribed && allowance.totalAvailable <= 0) {
      const waitText = allowance.remainingWaitMs > 0 ? formatWaitTime(allowance.remainingWaitMs) : '12:00 AM';
      const buttons = [
        [Markup.button.callback(`Unlock All ${totalVideos} Videos (${starsPrice} Stars)`, 'action_buy_stars_1day')]
      ];
      if (canShowWebApp && adStatus.remainingToday > 0) {
        buttons.push([Markup.button.webApp(`Watch Ad (+${adStatus.bonusVideosPerAd} Videos)`, `${adStatus.miniAppUrl}/reward`)]);
      }
      return ctx.reply(
        `<b>Daily Free Limit Reached</b>\n\n` +
        `• <b>Collection:</b> ${escapeHtml(collection.title)}\n` +
        `• <b>Videos Left Locked:</b> <b>${totalVideos}</b> of ${totalVideos}\n\n` +
        `You have <b>0</b> free videos remaining today (resets at <b>12:00 AM</b> — in <b>${waitText}</b>).\n\n` +
        `Upgrade to <b>Premium</b> to unlock all <b>${totalVideos}</b> videos immediately${adStatus.enabled && adStatus.remainingToday > 0 ? ', or watch a short ad for bonus videos' : ''}.`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) }
      );
    }

    const maxVideos = allowance.isSubscribed ? Infinity : allowance.totalAvailable;
    const cappedCount = Math.min(totalVideos, allowance.isSubscribed ? totalVideos : allowance.totalAvailable);
    const isPartial = !allowance.isSubscribed && cappedCount < totalVideos;

    await ctx.reply(
      isPartial
        ? `<b>${escapeHtml(collection.title)}</b>\n\nSending <b>${cappedCount}</b> of <b>${totalVideos}</b> videos (your remaining free limit). <b>${totalVideos - cappedCount}</b> video${(totalVideos - cappedCount) === 1 ? '' : 's'} will stay locked.`
        : `<b>${escapeHtml(collection.title)}</b>\n\nSending all <b>${totalVideos}</b> video${totalVideos === 1 ? '' : 's'}...`,
      { parse_mode: 'HTML' }
    );

    const result = await sendCollectionToUser(bot, ctx.chat.id, collection, { maxVideos });

    if (!allowance.isSubscribed && result.sent > 0) {
      await consumeUserVideoAllowance(ctx.chat.id, result.sent);
    }

    // Always notify the user how many videos are left (both in the collection and in their daily free limit)
    if (allowance.isSubscribed) {
      return ctx.reply(
        `<b>Collection Delivered</b>\n\n` +
        `• <b>Collection:</b> ${escapeHtml(collection.title)}\n` +
        `• <b>Videos Sent:</b> ${result.sent} of ${result.totalInCollection}\n` +
        `• <b>Videos Left:</b> ${result.lockedRemaining}\n` +
        (result.failed > 0 ? `• <b>Unavailable:</b> ${result.failed}\n` : '') +
        `• <b>Saving:</b> Unlocked (Premium Access)`,
        { parse_mode: 'HTML' }
      );
    }

    const after = await getUserVideoAllowanceAsync(ctx.chat.id);
    const waitText = after.remainingWaitMs > 0 ? formatWaitTime(after.remainingWaitMs) : '12:00 AM';
    const followUpButtons = [];

    if (result.lockedRemaining > 0) {
      followUpButtons.push([
        Markup.button.callback(`Unlock Remaining ${result.lockedRemaining} Video${result.lockedRemaining === 1 ? '' : 's'} (${starsPrice} Stars)`, 'action_buy_stars_1day')
      ]);
      if (canShowWebApp && after.adStatus?.remainingToday > 0) {
        followUpButtons.push([
          Markup.button.webApp(`Watch Ad (+${after.adStatus.bonusVideosPerAd} Videos)`, `${after.adStatus.miniAppUrl}/reward`)
        ]);
      }
    } else if (after.totalAvailable <= 0) {
      followUpButtons.push([Markup.button.callback(`Upgrade to Premium (${starsPrice} Stars)`, 'action_buy_stars_1day')]);
      if (canShowWebApp && after.adStatus?.remainingToday > 0) {
        followUpButtons.push([
          Markup.button.webApp(`Watch Ad (+${after.adStatus.bonusVideosPerAd} Videos)`, `${after.adStatus.miniAppUrl}/reward`)
        ]);
      }
    }

    const statusLine = result.lockedRemaining > 0
      ? `Upgrade to <b>Premium (${starsPrice} Stars / 24h)</b> to unlock the remaining <b>${result.lockedRemaining}</b> video${result.lockedRemaining === 1 ? '' : 's'} right now and enable saving/forwarding, or wait until <b>12:00 AM</b> (in <b>${waitText}</b>) for your free limit to reset.`
      : `All videos in this collection have been sent. You have <b>${after.remainingFree}</b> free video${after.remainingFree === 1 ? '' : 's'} left today (resets at <b>12:00 AM</b>).`;

    return ctx.reply(
      `<b>${result.lockedRemaining > 0 ? 'Free Limit Reached — Partial Collection Sent' : 'Collection Delivered'}</b>\n\n` +
      `• <b>Collection:</b> ${escapeHtml(collection.title)}\n` +
      `• <b>Videos Sent:</b> ${result.sent} of ${result.totalInCollection}\n` +
      `• <b>Videos Left in Collection:</b> <b>${result.lockedRemaining}</b>\n` +
      (result.failed > 0 ? `• <b>Unavailable:</b> ${result.failed}\n` : '') +
      `• <b>Free Videos Left Today:</b> ${after.remainingFree} (resets 12:00 AM)\n` +
      `• <b>Bonus Videos Left:</b> ${after.remainingBonus}\n\n` +
      `${statusLine}`,
      {
        parse_mode: 'HTML',
        ...(followUpButtons.length > 0 ? Markup.inlineKeyboard(followUpButtons) : {})
      }
    );
  };

  bot.command(['collection', 'col'], async (ctx) => {
    const rawCode = ctx.message.text.replace(/^\/(collection|col)(@\w+)?\s*/i, '').trim();
    return handleCollectionRedeem(ctx, rawCode);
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
    const starsPrice = getStarsPrice();

    if (!access.allowed) {
      if (access.reason === 'banned') {
        return ctx.reply('Your account has been restricted by the administrator.');
      }

      const freeLimit = getFreeVideosLimit();
      const waitText = access.remainingWaitMs > 0
        ? formatWaitTime(access.remainingWaitMs)
        : '12:00 AM';
      const adStatus = access.adStatus || getAdRewardStatus(ctx.chat.id);
      const canShowWebApp = ctx.chat.type === 'private' && adStatus.enabled && adStatus.miniAppUrl.startsWith('https://');

      let adLine = '';
      if (adStatus.enabled) {
        if (adStatus.remainingToday > 0) {
          adLine = `\n• <b>Option 2 — Watch a Short Ad:</b> Unlock <b>+${adStatus.bonusVideosPerAd} free bonus videos</b> instantly (${adStatus.remainingToday}/${adStatus.maxPerDay} ad rewards left today).`;
        } else {
          adLine = `\n• <b>Option 2 — Daily Ad Limit Reached:</b> Ad rewards reset at 12:00 AM.`;
        }
      }
      const waitOptionNum = adStatus.enabled ? 'Option 3' : 'Option 2';

      const paywallMsg = `
<b>Daily Free Limit Reached</b>

You have used all <b>${freeLimit}</b> free video${freeLimit === 1 ? '' : 's'} for today.

<b>How to continue:</b>
• <b>Option 1 — Buy Premium (${starsPrice} Telegram Stars):</b> Get instant unlimited videos for 24 hours, plus permission to save and forward any video.${adLine}
• <b>${waitOptionNum} — Wait Until 12:00 AM:</b> Your free daily limit resets automatically in <b>${waitText}</b>.

Choose an option below to keep watching:
`.trim();

      const paywallButtons = [
        [Markup.button.callback(`Buy Premium Now (${starsPrice} Stars)`, 'action_buy_stars_1day')]
      ];
      if (canShowWebApp && adStatus.remainingToday > 0) {
        const label = adStatus.cooldownRemainingSeconds > 0
          ? `Watch Ad (Ready in ${adStatus.cooldownRemainingSeconds}s)`
          : `Watch Ad (+${adStatus.bonusVideosPerAd} Videos)`;
        paywallButtons.push([Markup.button.webApp(label, `${adStatus.miniAppUrl}/reward`)]);
      }
      paywallButtons.push([
        Markup.button.callback('Premium Benefits', 'action_sub_info'),
        Markup.button.callback('Contact Admin', 'action_request')
      ]);

      return ctx.reply(paywallMsg, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard(paywallButtons)
      });
    }

    const res = await sendRandomVideoToClient(bot, ctx.chat.id);
    if (!res.success) {
      await ctx.reply(`Could not retrieve video: ${res.error}`);
      return;
    }

    if (access.reason === 'free_trial') {
      await incrementFreeVideoUsed(ctx.chat.id);
    } else if (access.reason === 'ad_bonus') {
      await consumeBonusVideo(ctx.chat.id);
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
    const starsPrice = getStarsPrice();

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

    const freeLimit = getFreeVideosLimit();
    const planMsg = `
<b>TellMan Premium Pass (24 Hours)</b>

Upgrade for full, unrestricted access to the entire video catalog.

<b>Free vs. Premium:</b>
• <b>Daily Videos:</b> Free (${freeLimit} / day) | <b>Premium: Unlimited</b>
• <b>Save &amp; Forward:</b> Free (Locked) | <b>Premium: Unlocked</b>
• <b>Wait Time:</b> Free (Resets 12:00 AM) | <b>Premium: Instant Access</b>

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
    const adminChatId = getAdminChatId();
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
    const adminChatId = getAdminChatId();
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
      const adsLabel = settings.adsEnabled
        ? `📺 Ads: ON (${String(settings.adProvider || 'test').toUpperCase()})`
        : '📺 Ads: OFF';
      const collectionsCount = getCollectionCount();

      const adminStatsMsg = `
👑 <b>Admin Control & Channel Stats</b>

👥 <b>Total Clients:</b> ${globalStats.totalClients} (${freeClientsCount} Free / ${globalStats.subscribedClients} VIP)
🚫 <b>Blocked Users:</b> ${globalStats.bannedClients || 0}
🟢 <b>Active VIP Subscribers:</b> ${globalStats.subscribedClients}
💰 <b>Stars Revenue:</b> ${revenue.totalStars} XTR (Today: ${revenue.todayStars} | Conv: ${revenue.conversionRate}%)
📺 <b>Ad Rewards Granted:</b> ${globalStats.totalAdRewards || 0} (${settings.adsEnabled ? String(settings.adProvider || 'test').toUpperCase() : 'OFF'})
📡 <b>Connected Channels:</b> ${activeChannels.length} active / ${allChannels.length} total
📼 <b>Channel Videos in Catalog:</b> ${videoCount}
🗂️ <b>Secret Collections:</b> ${collectionsCount}
🎥 <b>Total Videos Delivered:</b> ${globalStats.totalVideosSent}
📢 <b>Broadcasts Completed:</b> ${globalStats.broadcastsCount}
🛡️ <b>Free Content Lock:</b> ${settings.protectFreeVideos ? '🔒 Locked for Free / 🔓 VIP Can Save' : '🔓 Disabled'}
🔥 <b>Database:</b> ${dbStatusLine}
`.trim();

      const adminKeyboard = Markup.inlineKeyboard([
        [
          Markup.button.callback('📣 Broadcast Media / Text', 'admin_prompt_bcast_message'),
          Markup.button.callback('🎲 Broadcast Video', 'admin_prompt_bcast_random')
        ],
        [
          Markup.button.callback('📋 Clients & Profiles', 'admin_list_clients'),
          Markup.button.callback('📡 Channels & Groups', 'admin_list_channels')
        ],
        [
          Markup.button.callback('🗂️ Secret Collections', 'admin_list_collections'),
          Markup.button.callback('➕ New Collection', 'admin_new_collection')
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
          Markup.button.callback(adsLabel, 'admin_toggle_ads'),
          Markup.button.callback('⚙️ Live Settings', 'admin_settings')
        ],
        [
          Markup.button.callback('🔄 Sync Firebase DB', 'admin_sync_db')
        ]
      ]);

      return ctx.reply(adminStatsMsg, { parse_mode: 'HTML', ...adminKeyboard });
    }

    const access = await canUserAccessVideoAsync(ctx.chat.id);
    const client = getClient(ctx.chat.id);
    const subStatus = access.status || getSubscriptionStatus(ctx.chat.id);
    const starsPrice = getStarsPrice();
    const payments = getClientPaymentSummary(ctx.chat.id);
    const adStatus = getAdRewardStatus(ctx.chat.id);

    let subText;
    if (subStatus.isSubscribed) {
      subText = subStatus.isAdmin
        ? 'Active (Admin)'
        : `Premium Active (Expires in ${subStatus.remainingHours}h — saving unlocked)`;
    } else if (access.allowed && access.reason === 'free_trial') {
      subText = `Free Plan (${access.remainingFree} free video(s) remaining)`;
    } else if (access.allowed && access.reason === 'ad_bonus') {
      subText = `Free Limit Reached (Using ${access.remainingBonus} ad-bonus video(s))`;
    } else {
      const waitText = access.remainingWaitMs > 0 ? formatWaitTime(access.remainingWaitMs) : '12:00 AM';
      subText = `Free Limit Reached (Resets at 12:00 AM — in ${waitText})`;
    }

    const handle = client?.username ? client.username : 'Not set';
    const userStatsMsg = `
<b>My Profile &amp; Account</b>

• <b>Name:</b> ${escapeHtml(client?.firstName || ctx.from.first_name || 'User')}
• <b>Username:</b> ${escapeHtml(handle)}
• <b>User ID:</b> <code>${ctx.chat.id}</code>
• <b>Plan Status:</b> ${subText}
• <b>Bonus Videos (Ads):</b> ${adStatus.bonusVideos} (Ads today: ${adStatus.usedToday}/${adStatus.maxPerDay})
• <b>Videos Watched:</b> ${client?.videosReceived || 0}
• <b>Total Stars Paid:</b> ${payments.totalStars} XTR
• <b>Member Since:</b> ${client?.firstSeen ? new Date(client.firstSeen).toLocaleDateString() : 'Today'}
`.trim();

    const buttons = [];
    if (!subStatus.isSubscribed) {
      buttons.push([Markup.button.callback(`Upgrade to Premium (${starsPrice} Stars)`, 'action_buy_stars_1day')]);
      if (ctx.chat.type === 'private' && adStatus.enabled && adStatus.miniAppUrl.startsWith('https://')) {
        buttons.push([Markup.button.webApp(`Watch Ad (+${adStatus.bonusVideosPerAd} Videos)`, `${adStatus.miniAppUrl}/reward`)]);
      }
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
      chargeId: `admin_gift_${targetChatId}_${Date.now()}`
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
/collection &lt;code&gt; - Unlock a video collection with a secret code
/reward - Watch a short ad for bonus videos
/plan - View Premium Pass benefits &amp; pricing
/profile - View your profile and subscription status
/request - Request a video or contact support
/cancel - Cancel current action
/help - Show this help guide
`.trim();

    if (isAdmin(ctx)) {
      helpMsg += `\n\n<b>Admin Commands:</b>
   • /settings - View live Firestore settings (no restart needed)
   • /set &lt;key&gt; &lt;value&gt; - Update any setting live in Firestore
   • /user &lt;@username|id&gt; - View any client profile + quick actions
   • /channels - View &amp; access connected channels/groups
   • /connect_channel &lt;id&gt; | /disconnect_channel &lt;id&gt; | /leave_channel &lt;id&gt;
   • /announce [msg] - Broadcast ANY media with caption (Users / VIP / Free / Channels / Everywhere)
   • /reply &lt;user_id&gt; &lt;message&gt; - Reply directly to user
   • /grant_sub &lt;user_id&gt; [days] - Grant Premium Pass
   • /revenue - View Stars revenue &amp; payment analytics
   • /ban &lt;user_id&gt; [reason] | /unban &lt;user_id&gt; | /banlist - Manage blocklist
   • /protect_free [on|off] - Toggle saving lock on free videos (VIP always saves)
   • /reminders [on|off] - Toggle auto expiry reminders
   • /ads [on|off] - Toggle rewarded ads Mini App
   • /new_collection [CODE] [Title] - Create a secret video collection (videos, links, or .txt file)
   • /collections - List &amp; manage secret collections
   • /add_to_collection &lt;CODE&gt; - Append videos, links, or a .txt file (unlimited links)
   • /add_links &lt;CODE&gt; (newline links or .txt caption) - Bulk upload links safely to DB channel
   • /col_jobs - View / stop active bulk upload jobs
   • /toggle_collection &lt;CODE&gt; | /del_collection &lt;CODE&gt;
   • /set_collection_access &lt;CODE&gt; &lt;all|vip&gt;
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

    // 1b. Admin editing caption on pending broadcast draft
    if (isAdmin(ctx) && adminSession?.state === 'WAITING_BROADCAST_CAPTION' && adminSession?.draft) {
      if (msg.text === '/cancel') {
        userSessions.set(ctx.from.id, { state: 'PENDING_ADMIN_BROADCAST', draft: adminSession.draft });
        return showBroadcastSegmentConfirm(ctx, adminSession.draft, adminSession.previewText || '');
      }
      const newCaption = msg.text || msg.caption || '';
      const updatedDraft = {
        ...adminSession.draft,
        caption: newCaption
      };
      const previewText = `\n\n<b>Caption Preview:</b>\n<blockquote>${escapeHtml(newCaption.slice(0, 350))}${newCaption.length > 350 ? '...' : ''}</blockquote>`;
      return showBroadcastSegmentConfirm(ctx, updatedDraft, previewText, adminSession.targetChatId || null);
    }

    // 1c. Admin composing broadcast (ANY media + caption or text) to users / channels / groups
    if (isAdmin(ctx) && adminSession?.state === 'WAITING_ADMIN_BROADCAST') {
      if (msg.text === '/cancel') {
        userSessions.delete(ctx.from.id);
        return ctx.reply('Broadcast cancelled.', mainKeyboard);
      }

      if (msg.text && (msg.text.startsWith('/') || MAIN_MENU_BUTTON_LABELS.has(msg.text))) {
        userSessions.delete(ctx.from.id);
        return next();
      }

      const isMedia = Boolean(
        msg.photo || msg.video || msg.document || msg.audio ||
        msg.voice || msg.animation || msg.sticker || msg.video_note
      );

      const draft = (msg.text && !isMedia)
        ? { text: escapeHtml(msg.text) }
        : {
            fromChatId: ctx.chat.id,
            messageId: msg.message_id,
            captionEntities: msg.caption_entities || undefined,
            isMedia
          };

      let previewText = '';
      if (msg.text && !isMedia) {
        previewText = `\n\n<b>Preview:</b>\n<blockquote>${escapeHtml(msg.text.slice(0, 350))}${msg.text.length > 350 ? '...' : ''}</blockquote>`;
      } else if (msg.caption) {
        previewText = `\n\n<b>Media + Caption Preview:</b>\n<blockquote>${escapeHtml(msg.caption.slice(0, 350))}${msg.caption.length > 350 ? '...' : ''}</blockquote>`;
      } else {
        previewText = '\n\n<b>Preview:</b> <i>Media message ready (tap Edit Caption to add a caption).</i>';
      }

      return showBroadcastSegmentConfirm(ctx, draft, previewText, adminSession.targetChatId || null);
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

    // 1d. Admin sending a .txt file with caption "/add_links CODE" or "/new_collection CODE [Title]"
    if (isAdmin(ctx) && isTextLinksDocument(msg.document) && msg.caption) {
      const cap = msg.caption.trim();
      const addMatch = cap.match(/^\/(add_links|addlinks|add_to_collection|addcol)(?:@\w+)?\s+([A-Za-z0-9_-]{3,32})/i);
      const newMatch = cap.match(/^\/(new_collection|newcol)(?:@\w+)?\s+([A-Za-z0-9_-]{3,32})(?:\s+([\s\S]+))?$/i);
      if (addMatch) {
        const targetCode = normalizeCollectionCode(addMatch[2]);
        try {
          const links = await extractLinksFromTextDocument(bot, msg.document);
          if (links.length === 0) return ctx.reply('No valid http:// or https:// links found in that text file.');
          return handleCollectionLinksUpload(ctx, targetCode, links, false, msg.document.file_name || 'links.txt');
        } catch (err) {
          return ctx.reply(`Could not read text file: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
        }
      }
      if (newMatch) {
        const targetCode = normalizeCollectionCode(newMatch[2]);
        const title = (newMatch[3] || '').trim() || `Collection ${targetCode}`;
        const created = createCollection({ code: targetCode, title, createdBy: ctx.from.id });
        if (!created.ok) {
          return ctx.reply(escapeHtml(created.error), { parse_mode: 'HTML' });
        }
        try {
          const links = await extractLinksFromTextDocument(bot, msg.document);
          if (links.length === 0) return ctx.reply(`Collection <code>${targetCode}</code> created, but no valid links were found in the file.`, { parse_mode: 'HTML' });
          return handleCollectionLinksUpload(ctx, targetCode, links, false, msg.document.file_name || 'links.txt');
        } catch (err) {
          return ctx.reply(`Collection <code>${targetCode}</code> created, but failed reading file: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
        }
      }
    }

    // 1e. Admin adding videos, .txt link file, OR multi-line direct CDN links interactively to a secret collection
    if (isAdmin(ctx) && adminSession?.state === 'WAITING_COLLECTION_VIDEOS') {
      if (msg.text === '/cancel') {
        userSessions.delete(ctx.from.id);
        return ctx.reply('Collection video upload cancelled.', mainKeyboard);
      }
      if (msg.text === '/done') {
        return finishCollectionSession(ctx, adminSession);
      }
      if (msg.text && (msg.text.startsWith('/') || MAIN_MENU_BUTTON_LABELS.has(msg.text))) {
        userSessions.delete(ctx.from.id);
        return next();
      }

      // A) Text file (.txt) containing unlimited links (best for 100+ links!)
      if (isTextLinksDocument(msg.document)) {
        try {
          await ctx.reply(`Reading links from <code>${escapeHtml(msg.document.file_name || 'links.txt')}</code>...`, { parse_mode: 'HTML' });
          const links = await extractLinksFromTextDocument(bot, msg.document);
          if (links.length === 0) {
            return ctx.reply('No valid http:// or https:// links found in that text file. Send another .txt file or tap Done & Save.');
          }
          return handleCollectionLinksUpload(ctx, adminSession.code, links, true, msg.document.file_name || 'links.txt');
        } catch (err) {
          return ctx.reply(`Could not read text file: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
        }
      }

      // B) Direct CDN links / Telegram post links pasted as text (one per line)
      const colMedia = extractVideoMedia(msg);
      if (!colMedia) {
        const textToScan = msg.text || msg.caption || '';
        const links = extractLinksFromText(textToScan);
        if (links.length > 0) {
          return handleCollectionLinksUpload(ctx, adminSession.code, links, true);
        }
        return ctx.reply(
          'Please send:\n• A <b>.txt file</b> containing all links (recommended for 100+ links)\n• A video file / forwarded video\n• Or short pasted CDN links (one per line)\n\nTap <b>Done &amp; Save</b> or send /cancel when finished.',
          { parse_mode: 'HTML' }
        );
      }

      // B) Direct video file / forwarded video -> also upload (copy) into the DB channel!
      const dbChannelId = getConfiguredChannelId();
      const forwardChatId = msg.forward_from_chat?.id || msg.forward_origin?.chat?.id || null;
      const forwardMsgId = msg.forward_from_message_id || msg.forward_origin?.message_id || null;
      let storedChannelId = forwardChatId ? String(forwardChatId) : null;
      let storedMsgId = forwardMsgId || null;

      if (dbChannelId && String(forwardChatId || '') !== String(dbChannelId)) {
        try {
          const copied = await bot.telegram.copyMessage(dbChannelId, ctx.chat.id, msg.message_id);
          storedChannelId = String(dbChannelId);
          storedMsgId = copied?.message_id || null;
          addChannelVideo({
            fileId: colMedia.media.file_id,
            fileUniqueId: colMedia.media.file_unique_id,
            channelId: String(dbChannelId),
            messageId: storedMsgId,
            caption: msg.caption || '',
            duration: colMedia.media.duration || 0,
            width: colMedia.media.width || null,
            height: colMedia.media.height || null,
            sourceType: 'collection_admin_upload'
          });
        } catch (err) {
          console.warn(`[CollectionDBUpload] Failed copying video to DB channel ${dbChannelId}:`, err.message);
        }
      }

      const res = addVideoToCollection(adminSession.code, {
        fileId: colMedia.media.file_id,
        fileUniqueId: colMedia.media.file_unique_id,
        channelId: storedChannelId,
        messageId: storedMsgId,
        caption: msg.caption || '',
        duration: colMedia.media.duration || 0,
        width: colMedia.media.width || null,
        height: colMedia.media.height || null
      });
      if (!res.ok) {
        return ctx.reply(`Could not add video: ${escapeHtml(res.error)}`, { parse_mode: 'HTML' });
      }
      const dbNote = storedChannelId && dbChannelId && String(storedChannelId) === String(dbChannelId)
        ? ' (also saved to DB channel)'
        : '';
      const statusText = res.added
        ? `Added video <b>#${res.total}</b> to <code>${escapeHtml(adminSession.code)}</code>${dbNote}.`
        : `Duplicate video skipped (Total: <b>${res.total}</b>).`;
      return ctx.reply(
        `${statusText}\nSend more videos, paste CDN links (one per line), or tap <b>Done &amp; Save</b>.`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [
              Markup.button.callback(`Done & Save (${res.total})`, `admin_col_done_${adminSession.code}`),
              Markup.button.callback('Cancel', 'admin_col_cancel')
            ]
          ])
        }
      );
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
  // ADMIN SEGMENTED BROADCAST (ANY MEDIA + CAPTION)
  // ==========================================

  const showBroadcastSegmentConfirm = async (ctx, draft, previewText, targetChatId = null) => {
    await loadClientsFromFirestore();
    const allRecipients = filterRecipientsBySegment('all');
    const freeRecipients = filterRecipientsBySegment('free');
    const vipRecipients = filterRecipientsBySegment('vip');
    const connectedChats = getConnectedChannelsAndGroups();

    userSessions.set(ctx.from.id, {
      state: 'PENDING_ADMIN_BROADCAST',
      draft,
      previewText,
      targetChatId
    });

    if (targetChatId) {
      const ch = getChannel(targetChatId);
      const chatLabel = ch?.title || targetChatId;
      const rows = [
        [Markup.button.callback(`Post to ${chatLabel.slice(0, 22)}`, 'admin_confirm_bcast_target')]
      ];
      if (draft.fromChatId) {
        rows.push([Markup.button.callback('Edit / Add Caption', 'admin_edit_bcast_caption')]);
      }
      rows.push([Markup.button.callback('Cancel', 'admin_cancel_bcast_message')]);

      return ctx.reply(
        `<b>Confirm Post to Connected Chat</b>\n\n` +
        `• <b>Destination:</b> <b>${escapeHtml(chatLabel)}</b> (<code>${targetChatId}</code>)` +
        previewText,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) }
      );
    }

    const everywhereCount = allRecipients.length + connectedChats.length;
    const rows = [
      [Markup.button.callback(`All Users (${allRecipients.length})`, 'admin_confirm_bcast_all')],
      [
        Markup.button.callback(`Free Only (${freeRecipients.length})`, 'admin_confirm_bcast_free'),
        Markup.button.callback(`VIP Only (${vipRecipients.length})`, 'admin_confirm_bcast_vip')
      ],
      [
        Markup.button.callback(`Channels & Groups (${connectedChats.length})`, 'admin_confirm_bcast_channels'),
        Markup.button.callback(`Everywhere (${everywhereCount})`, 'admin_confirm_bcast_everywhere')
      ]
    ];
    if (draft.fromChatId) {
      rows.push([Markup.button.callback('Edit / Add Caption', 'admin_edit_bcast_caption')]);
    }
    rows.push([Markup.button.callback('Cancel', 'admin_cancel_bcast_message')]);

    return ctx.reply(
      `<b>Choose Target Audience &amp; Confirm Broadcast</b>\n\n` +
      `• <b>All Users:</b> ${allRecipients.length}\n` +
      `• <b>Free Users Only:</b> ${freeRecipients.length}\n` +
      `• <b>VIP Users Only:</b> ${vipRecipients.length}\n` +
      `• <b>Connected Channels &amp; Groups:</b> ${connectedChats.length}` +
      previewText,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard(rows)
      }
    );
  };

  const promptAdminBroadcastMessage = async (ctx, targetChatId = null) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');

    await loadClientsFromFirestore();
    const allRecipients = filterRecipientsBySegment('all');
    const freeRecipients = filterRecipientsBySegment('free');
    const vipRecipients = filterRecipientsBySegment('vip');
    const connectedChats = getConnectedChannelsAndGroups();

    if (!targetChatId && allRecipients.length === 0 && connectedChats.length === 0) {
      return ctx.reply('No active users or connected channels/groups found yet.');
    }

    userSessions.set(ctx.from.id, { state: 'WAITING_ADMIN_BROADCAST', targetChatId });

    const destLine = targetChatId
      ? `<b>Target:</b> <b>${escapeHtml(getChannel(targetChatId)?.title || targetChatId)}</b> (<code>${targetChatId}</code>)`
      : `<b>Available Targets:</b> ${allRecipients.length} Users (${freeRecipients.length} Free / ${vipRecipients.length} VIP) + ${connectedChats.length} Connected Channels/Groups`;

    return ctx.reply(
      `<b>Broadcast Any Media or Message</b>\n\n` +
      `${destLine}\n\n` +
      `Send anything below:\n` +
      `• Text announcement\n` +
      `• Photo, video, GIF, document, audio, or voice (with caption)\n` +
      `• Forwarded post (sent cleanly without forward tag)\n\n` +
      `<i>Captions and formatting are preserved. You can also edit/add a caption on the next step. Type /cancel to abort.</i>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('Cancel', 'admin_cancel_bcast_message')]
        ])
      }
    );
  };

  bot.command(['announce', 'msgall', 'send_all', 'broadcast_msg'], async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Only admins can send broadcasts.');

    const text = ctx.message.text.replace(/^\/(announce|msgall|send_all|broadcast_msg)(@\w+)?\s*/i, '').trim();
    if (!text) {
      return promptAdminBroadcastMessage(ctx);
    }

    const previewText = `\n\n<b>Preview:</b>\n<blockquote>${escapeHtml(text.slice(0, 350))}${text.length > 350 ? '...' : ''}</blockquote>`;
    return showBroadcastSegmentConfirm(
      ctx,
      { text: escapeHtml(text) },
      previewText
    );
  });

  bot.action('admin_prompt_bcast_message', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    await promptAdminBroadcastMessage(ctx);
  });

  bot.action('admin_edit_bcast_caption', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const session = userSessions.get(ctx.from.id);
    if (!session?.draft) {
      return ctx.answerCbQuery('Draft expired');
    }
    userSessions.set(ctx.from.id, {
      state: 'WAITING_BROADCAST_CAPTION',
      draft: session.draft,
      previewText: session.previewText,
      targetChatId: session.targetChatId || null
    });
    await ctx.answerCbQuery();
    await ctx.reply('Send the new caption text for this media message (or /cancel to keep current caption):');
  });

  bot.action('admin_cancel_bcast_message', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    userSessions.delete(ctx.from.id);
    await ctx.answerCbQuery('Cancelled');
    await ctx.reply('Broadcast cancelled.');
  });

  bot.action(/^admin_confirm_bcast_(all|free|vip|channels|everywhere|target|message)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');

    const rawSeg = ctx.match[1];
    const segment = rawSeg === 'message' ? 'all' : rawSeg;
    const session = userSessions.get(ctx.from.id);
    if (!session || session.state !== 'PENDING_ADMIN_BROADCAST' || !session.draft) {
      await ctx.answerCbQuery('Draft expired');
      return ctx.reply('Broadcast draft expired. Use /announce or tap Broadcast Media / Text to start again.');
    }

    const draft = session.draft;
    const targetChatId = rawSeg === 'target' ? session.targetChatId : null;
    userSessions.delete(ctx.from.id);
    await ctx.answerCbQuery('Sending broadcast...');

    const labelMap = {
      all: 'All Active Users',
      free: 'Free Users',
      vip: 'VIP Users',
      channels: 'Connected Channels & Groups',
      everywhere: 'All Users + Connected Channels/Groups',
      target: getChannel(targetChatId)?.title || String(targetChatId)
    };
    const segmentLabel = labelMap[rawSeg] || segment;
    const statusMsg = await ctx.reply(`Sending broadcast to <b>${escapeHtml(segmentLabel)}</b>...`, { parse_mode: 'HTML' });

    const summary = await broadcastMessageToAll(bot, draft, {
      segment: rawSeg === 'target' ? 'channels' : segment,
      targetChatId,
      onProgress: async (done, total, partial) => {
        await bot.telegram.editMessageText(
          ctx.chat.id,
          statusMsg.message_id,
          undefined,
          `Sending to ${segmentLabel}... (${done}/${total}) • Delivered: ${partial.sent}`
        ).catch(() => {});
      }
    });

    await ctx.reply(
      `<b>Broadcast Completed</b>\n\n` +
      `• <b>Target:</b> ${escapeHtml(segmentLabel)}\n` +
      `• <b>Total Targeted:</b> ${summary.total}\n` +
      `• <b>Delivered:</b> ${summary.sent} (Users: ${summary.usersSent || 0}, Channels/Groups: ${summary.channelsSent || 0})\n` +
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
    const adminChatId = getAdminChatId();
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
    const adminChatId = getAdminChatId();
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

  // User command: /reward (opens Telegram Mini App rewarded ad page)
  bot.command(['reward', 'rewards', 'watchad'], async (ctx) => {
    const adStatus = getAdRewardStatus(ctx.chat.id);
    if (!adStatus.enabled) {
      return ctx.reply('Rewarded ads are currently paused. Please try again later or upgrade to Premium with /plan.');
    }
    if (ctx.chat.type !== 'private') {
      return ctx.reply('Please open the bot in a private chat to watch rewarded ads and earn bonus videos.');
    }
    if (!adStatus.miniAppUrl.startsWith('https://')) {
      return ctx.reply('Reward Mini App URL must be HTTPS. Ask the administrator to configure miniAppUrl.');
    }

    const msg = `
<b>Free Video Rewards</b>

Watch a short sponsor clip to earn <b>+${adStatus.bonusVideosPerAd} bonus videos</b> instantly.

• <b>Current Bonus Balance:</b> ${adStatus.bonusVideos} video${adStatus.bonusVideos === 1 ? '' : 's'}
• <b>Rewards Used Today:</b> ${adStatus.usedToday} / ${adStatus.maxPerDay}
• <b>Mode:</b> ${escapeHtml(String(adStatus.provider || 'test').toUpperCase())}

Tap below to open the rewards player:
`.trim();

    return ctx.reply(msg, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.webApp(`Watch Ad (+${adStatus.bonusVideosPerAd} Videos)`, `${adStatus.miniAppUrl}/reward`)]
      ])
    });
  });

  // Admin command: /ads [on|off]
  bot.command('ads', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');
    const arg = ctx.message.text.split(' ').filter(Boolean)[1]?.toLowerCase();
    const current = getBotSettings().adsEnabled;
    const nextVal = arg === 'on' ? true : (arg === 'off' ? false : !current);
    const updated = updateBotSettings({ adsEnabled: nextVal });
    return ctx.reply(
      nextVal
        ? `<b>Rewarded Ads: ON</b>\nProvider: <code>${escapeHtml(updated.adProvider)}</code> | Bonus: +${updated.bonusVideosPerAd}/ad | Cap: ${updated.maxAdRewardsPerDay}/day`
        : '<b>Rewarded Ads: OFF</b>',
      { parse_mode: 'HTML' }
    );
  });

  bot.action('admin_toggle_ads', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const current = getBotSettings().adsEnabled;
    const nextVal = !current;
    const updated = updateBotSettings({ adsEnabled: nextVal });
    await ctx.answerCbQuery(nextVal ? 'Rewarded Ads ON' : 'Rewarded Ads OFF');
    await ctx.reply(
      nextVal
        ? `<b>Rewarded Ads: ON</b> (Provider: <code>${escapeHtml(updated.adProvider)}</code>)`
        : '<b>Rewarded Ads: OFF</b>',
      { parse_mode: 'HTML' }
    );
  });

  // ==========================================
  // ADMIN SECRET COLLECTIONS MANAGEMENT
  // ==========================================

  const handleCollectionLinksUpload = async (ctx, rawCode, links, keepSessionButtons = false, sourceName = null) => {
    const col = getCollectionByCode(rawCode);
    if (!col) {
      return ctx.reply('Collection not found. Check /collections.');
    }
    const dbChannelId = getConfiguredChannelId();
    const targetDesc = dbChannelId ? `DB channel (<code>${escapeHtml(dbChannelId)}</code>)` : 'admin chat';
    const chatId = ctx.chat.id;
    const fileLabel = sourceName ? ` from <code>${escapeHtml(sourceName)}</code>` : '';

    const progressMsg = await ctx.reply(
      `<b>Bulk Upload Started</b>\n\n` +
      `• <b>Collection:</b> ${escapeHtml(col.title)} (<code>${col.code}</code>)\n` +
      `• <b>Links Found:</b> <b>${links.length}</b>${fileLabel}\n` +
      `• <b>Destination:</b> ${targetDesc}\n` +
      `• <b>Pacing:</b> Safe rate-limit mode (retries automatically on 429)\n\n` +
      `<i>This runs in the background — the bot stays responsive and you can resend the same .txt file anytime to resume skipped links.</i>`,
      { parse_mode: 'HTML' }
    );

    const job = startBulkLinksUploadJob(bot, links, {
      dbChannelId,
      collectionCode: col.code,
      collectionTitle: col.title,
      fallbackChatId: chatId,
      onProgress: async (done, total, partial, _lastResult, activeJob) => {
        const pct = Math.round((done / Math.max(total, 1)) * 100);
        await bot.telegram.editMessageText(
          chatId,
          progressMsg.message_id,
          undefined,
          `<b>Uploading Collection Links (${pct}%)</b>\n\n` +
          `• <b>Collection:</b> <code>${col.code}</code> (Job: <code>${activeJob.jobId}</code>)\n` +
          `• <b>Progress:</b> ${done} / ${total}\n` +
          `• <b>Uploaded:</b> ${partial.uploaded} | <b>Duplicates:</b> ${partial.duplicates} | <b>Failed:</b> ${partial.failed}`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
              [Markup.button.callback('Stop Upload', `admin_col_stop_job_${activeJob.jobId}`)]
            ])
          }
        ).catch(() => {});
      },
      onComplete: async (summary, finishedJob) => {
        const updatedCol = getCollectionByCode(col.code);
        const totalNow = (updatedCol?.videos || []).length;
        const failedItems = (summary.details || []).filter(d => !d.ok);
        const heading = summary.cancelled ? 'Link Upload Stopped' : 'Link Upload Completed';

        let report =
          `<b>${heading}</b>\n\n` +
          `• <b>Collection:</b> ${escapeHtml(col.title)} (<code>${col.code}</code>)\n` +
          `• <b>Job ID:</b> <code>${finishedJob.jobId}</code>\n` +
          `• <b>Total Links:</b> ${summary.total}\n` +
          `• <b>Uploaded &amp; Added:</b> ${summary.uploaded}\n` +
          `• <b>Duplicates Skipped:</b> ${summary.duplicates}\n` +
          `• <b>Failed:</b> ${summary.failed}\n` +
          `• <b>Collection Total Now:</b> <b>${totalNow}</b> video${totalNow === 1 ? '' : 's'}`;

        if (summary.error) {
          report += `\n• <b>Error:</b> ${escapeHtml(summary.error)}`;
        }

        if (failedItems.length > 0 && failedItems.length <= 8) {
          const failedLines = failedItems.map(
            (d, i) => `${i + 1}. <code>${escapeHtml(d.url.slice(0, 60))}</code>\n   <i>${escapeHtml(d.error || 'Failed')}</i>`
          );
          report += `\n\n<b>Failed Links:</b>\n${failedLines.join('\n')}`;
        }

        const extraOpts = keepSessionButtons
          ? Markup.inlineKeyboard([
              [
                Markup.button.callback(`Done & Save (${totalNow})`, `admin_col_done_${col.code}`),
                Markup.button.callback('Cancel', 'admin_col_cancel')
              ]
            ])
          : {};

        await bot.telegram.sendMessage(chatId, report, { parse_mode: 'HTML', ...extraOpts }).catch(() => {});

        // If > 8 links failed, send them as a downloadable .txt file so nothing gets truncated!
        if (failedItems.length > 8) {
          const failedTxt = failedItems.map(d => `${d.url}  # ${d.error || 'Failed'}`).join('\n');
          await bot.telegram.sendDocument(
            chatId,
            {
              source: Buffer.from(failedTxt, 'utf8'),
              filename: `failed_links_${col.code}.txt`
            },
            { caption: `${failedItems.length} failed link(s) from ${col.code}` }
          ).catch(() => {});
        }
      }
    });

    // Update initial progress message immediately with Stop button & ETA
    await bot.telegram.editMessageReplyMarkup(
      chatId,
      progressMsg.message_id,
      undefined,
      Markup.inlineKeyboard([
        [Markup.button.callback(`Stop Upload (${job.newCount} new, ~${job.estimatedMinutes}m)`, `admin_col_stop_job_${job.jobId}`)]
      ]).reply_markup
    ).catch(() => {});
  };

  const finishCollectionSession = async (ctx, session) => {
    const code = session?.code;
    userSessions.delete(ctx.from.id);
    if (!code) return ctx.reply('No active collection session.');

    const col = getCollectionByCode(code);
    if (!col) return ctx.reply('Collection not found.');

    const botUsername = bot?.botInfo?.username || 'chugan_video_bot';
    const deepLink = `https://t.me/${botUsername}?start=col_${col.code}`;

    return ctx.reply(
      `<b>Collection Saved</b>\n\n` +
      `• <b>Title:</b> ${escapeHtml(col.title)}\n` +
      `• <b>Secret Code:</b> <code>${col.code}</code>\n` +
      `• <b>Videos:</b> ${(col.videos || []).length}\n` +
      `• <b>Access:</b> ${col.accessMode === 'vip' ? 'VIP Only' : 'All Users (Free limited to daily quota)'}\n\n` +
      `<b>Command:</b> <code>/collection ${col.code}</code>\n` +
      `<b>Share Link:</b> ${deepLink}`,
      { parse_mode: 'HTML', disable_web_page_preview: true }
    );
  };

  const startNewCollectionFlow = async (ctx, rawCode = '', rawTitle = '') => {
    const code = rawCode ? normalizeCollectionCode(rawCode) : generateSecretCode(8);
    if (!isValidCollectionCode(code)) {
      return ctx.reply('Secret code must be 3–32 characters using only letters, numbers, "-" or "_".');
    }
    const created = createCollection({
      code,
      title: rawTitle || `Collection ${code}`,
      createdBy: ctx.from.id
    });
    if (!created.ok) {
      return ctx.reply(escapeHtml(created.error), { parse_mode: 'HTML' });
    }
    userSessions.set(ctx.from.id, { state: 'WAITING_COLLECTION_VIDEOS', code });
    return ctx.reply(
      `<b>New Collection Created</b>\n\n` +
      `• <b>Title:</b> ${escapeHtml(created.collection.title)}\n` +
      `• <b>Secret Code:</b> <code>${code}</code>\n\n` +
      `Now send any of the following:\n` +
      `• A <b>.txt file</b> containing all links (recommended for 100+ / unlimited links)\n` +
      `• Videos / forwarded videos\n` +
      `• Short pasted CDN links (one per line)\n\n` +
      `Every file and link is uploaded safely to your DB channel with automatic rate-limit protection.\n` +
      `When finished, tap <b>Done &amp; Save</b> (or send /done).`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback('Done & Save', `admin_col_done_${code}`),
            Markup.button.callback('Cancel', 'admin_col_cancel')
          ]
        ])
      }
    );
  };

  const showCollectionsList = async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');
    const cols = listCollections();
    if (cols.length === 0) {
      return ctx.reply(
        `<b>No secret collections yet.</b>\n\nUse <code>/new_collection CODE Title</code> to create one.`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[Markup.button.callback('Create New Collection', 'admin_new_collection')]])
        }
      );
    }

    const botUsername = bot?.botInfo?.username || 'chugan_video_bot';
    let text = `<b>Secret Collections (${cols.length})</b>\n\n`;
    const rows = [];

    cols.slice(0, 12).forEach((c, idx) => {
      const status = c.isActive ? 'ACTIVE' : 'PAUSED';
      const access = c.accessMode === 'vip' ? 'VIP Only' : 'All (Free Capped)';
      text += `${idx + 1}. <b>${escapeHtml(c.title)}</b> [<code>${status}</code>]\n`;
      text += `   • Code: <code>${c.code}</code> | Videos: ${(c.videos || []).length} | Claims: ${c.claimsCount || 0}\n`;
      text += `   • Access: ${access} | Link: https://t.me/${botUsername}?start=col_${c.code}\n\n`;
      rows.push([
        Markup.button.callback(`+${c.code.slice(0, 8)} Videos`, `admin_col_add_${c.code}`),
        Markup.button.callback(c.isActive ? 'Pause' : 'Enable', `admin_col_toggle_${c.code}`),
        Markup.button.callback('Preview', `admin_col_preview_${c.code}`),
        Markup.button.callback('Delete', `admin_col_del_${c.code}`)
      ]);
    });

    rows.push([Markup.button.callback('Create New Collection', 'admin_new_collection')]);
    return ctx.reply(text, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...Markup.inlineKeyboard(rows)
    });
  };

  bot.command(['new_collection', 'newcol'], async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');
    const rest = ctx.message.text.replace(/^\/(new_collection|newcol)(@\w+)?\s*/i, '').trim();
    const parts = rest.split(/\s+/).filter(Boolean);
    const code = parts[0] || '';
    const title = parts.slice(1).join(' ');
    return startNewCollectionFlow(ctx, code, title);
  });

  bot.command(['collections', 'list_collections'], showCollectionsList);

  bot.command(['add_to_collection', 'addcol'], async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');
    const code = normalizeCollectionCode(ctx.message.text.replace(/^\/(add_to_collection|addcol)(@\w+)?\s*/i, '').trim());
    const col = getCollectionByCode(code);
    if (!col) return ctx.reply('Collection not found. Check /collections.');

    userSessions.set(ctx.from.id, { state: 'WAITING_COLLECTION_VIDEOS', code });
    return ctx.reply(
      `Send a <b>.txt file</b> (recommended for 100+ links), videos, OR short pasted CDN links to append to <b>${escapeHtml(col.title)}</b> (<code>${code}</code>).\nCurrent videos: <b>${(col.videos || []).length}</b>.`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback(`Done & Save (${(col.videos || []).length})`, `admin_col_done_${code}`),
            Markup.button.callback('Cancel', 'admin_col_cancel')
          ]
        ])
      }
    );
  });

  bot.command(['add_links', 'addlinks'], async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');
    const body = ctx.message.text.replace(/^\/(add_links|addlinks)(@\w+)?\s*/i, '').trim();
    const firstTokenMatch = body.match(/^([A-Za-z0-9_-]{3,32})\s+([\s\S]+)$/);
    if (!firstTokenMatch) {
      return ctx.reply(
        `Usage:\n<code>/add_links CODE\nhttps://cdn.example.com/video1.mp4\nhttps://cdn.example.com/video2.mp4</code>`,
        { parse_mode: 'HTML' }
      );
    }
    const code = normalizeCollectionCode(firstTokenMatch[1]);
    const links = extractLinksFromText(firstTokenMatch[2]);
    if (links.length === 0) {
      return ctx.reply('No valid http:// or https:// links found.');
    }
    return handleCollectionLinksUpload(ctx, code, links, false);
  });

  bot.command('col_jobs', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');
    const jobs = getActiveUploadJobs().filter(j => j.status === 'running');
    if (jobs.length === 0) {
      return ctx.reply('No active bulk upload jobs right now.');
    }
    let text = `<b>Active Bulk Upload Jobs (${jobs.length})</b>\n\n`;
    const rows = [];
    for (const j of jobs) {
      text += `• <code>${j.jobId}</code> — <b>${j.collectionCode}</b>: ${j.done}/${j.total} (Uploaded: ${j.uploaded}, Dup: ${j.duplicates}, Failed: ${j.failed})\n`;
      rows.push([Markup.button.callback(`Stop ${j.collectionCode} (${j.jobId.slice(0, 6)})`, `admin_col_stop_job_${j.jobId}`)]);
    }
    return ctx.reply(text, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
  });

  bot.action(/^admin_col_stop_job_([a-f0-9]+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const job = cancelUploadJob(ctx.match[1]);
    if (!job) return ctx.answerCbQuery('Job already finished');
    await ctx.answerCbQuery('Stopping after current video...');
    return ctx.reply(`Stopping job <code>${job.jobId}</code> (<b>${job.collectionCode}</b>) after the current upload finishes.`, { parse_mode: 'HTML' });
  });

  bot.command('toggle_collection', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');
    const code = normalizeCollectionCode(ctx.message.text.replace(/^\/toggle_collection(@\w+)?\s*/i, '').trim());
    const col = getCollectionByCode(code);
    if (!col) return ctx.reply('Collection not found.');
    const updated = setCollectionActive(code, !col.isActive);
    return ctx.reply(`Collection <code>${updated.code}</code> is now <b>${updated.isActive ? 'ACTIVE' : 'PAUSED'}</b>.`, { parse_mode: 'HTML' });
  });

  bot.command('set_collection_access', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');
    const parts = ctx.message.text.split(/\s+/).filter(Boolean);
    const code = normalizeCollectionCode(parts[1] || '');
    const mode = String(parts[2] || '').toLowerCase();
    const updated = setCollectionAccessMode(code, mode);
    if (!updated) {
      return ctx.reply('Usage: <code>/set_collection_access &lt;CODE&gt; &lt;all|vip&gt;</code>', { parse_mode: 'HTML' });
    }
    return ctx.reply(`Collection <code>${updated.code}</code> access mode set to <b>${updated.accessMode.toUpperCase()}</b>.`, { parse_mode: 'HTML' });
  });

  bot.command(['del_collection', 'delete_collection'], async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');
    const code = normalizeCollectionCode(ctx.message.text.replace(/^\/(del_collection|delete_collection)(@\w+)?\s*/i, '').trim());
    const ok = deleteCollection(code);
    return ctx.reply(ok ? `Deleted collection <code>${code}</code>.` : 'Collection not found.', { parse_mode: 'HTML' });
  });

  bot.action('admin_list_collections', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    return showCollectionsList(ctx);
  });

  bot.action('admin_new_collection', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    return startNewCollectionFlow(ctx);
  });

  bot.action(/^admin_col_done_([A-Z0-9_-]+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery('Saved');
    return finishCollectionSession(ctx, { code: ctx.match[1] });
  });

  bot.action('admin_col_cancel', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    userSessions.delete(ctx.from.id);
    await ctx.answerCbQuery('Cancelled');
    return ctx.reply('Collection session closed.');
  });

  bot.action(/^admin_col_add_([A-Z0-9_-]+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const code = ctx.match[1];
    const col = getCollectionByCode(code);
    if (!col) return ctx.answerCbQuery('Not found');
    userSessions.set(ctx.from.id, { state: 'WAITING_COLLECTION_VIDEOS', code });
    await ctx.answerCbQuery();
    return ctx.reply(
      `Send a <b>.txt file</b> (recommended for 100+ links), videos, OR short pasted CDN links to append to <b>${escapeHtml(col.title)}</b> (<code>${code}</code>). Current: <b>${(col.videos || []).length}</b>.`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback(`Done & Save (${(col.videos || []).length})`, `admin_col_done_${code}`),
            Markup.button.callback('Cancel', 'admin_col_cancel')
          ]
        ])
      }
    );
  });

  bot.action(/^admin_col_toggle_([A-Z0-9_-]+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const code = ctx.match[1];
    const col = getCollectionByCode(code);
    if (!col) return ctx.answerCbQuery('Not found');
    const updated = setCollectionActive(code, !col.isActive);
    await ctx.answerCbQuery(updated.isActive ? 'Enabled' : 'Paused');
    return ctx.reply(`Collection <code>${updated.code}</code> is now <b>${updated.isActive ? 'ACTIVE' : 'PAUSED'}</b>.`, { parse_mode: 'HTML' });
  });

  bot.action(/^admin_col_preview_([A-Z0-9_-]+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery('Sending preview...');
    return handleCollectionRedeem(ctx, ctx.match[1]);
  });

  bot.action(/^admin_col_del_([A-Z0-9_-]+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const code = ctx.match[1];
    const ok = deleteCollection(code);
    await ctx.answerCbQuery(ok ? 'Deleted' : 'Not found');
    return ctx.reply(ok ? `Deleted collection <code>${code}</code>.` : 'Collection not found.', { parse_mode: 'HTML' });
  });

  // /sync_channel <min_id> <max_id>: Scan a range of message IDs in the channel
  bot.command('sync_channel', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('⛔ Admin only command.');

    const parts = ctx.message.text.split(' ').filter(Boolean);
    const minId = parseInt(parts[1], 10);
    const maxId = parseInt(parts[2], 10);
    const channel = getConfiguredChannelId();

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

  // Admin Client Profile Viewer (by numeric ID or @username)
  const showClientProfile = async (ctx, identifier) => {
    await loadClientsFromFirestore();
    const client = findClientByIdentifier(identifier);
    if (!client) {
      return ctx.reply(
        `No client found matching <code>${escapeHtml(identifier)}</code>.\n` +
        `Try a numeric user ID (e.g. <code>/user 1296727385</code>) or username (e.g. <code>/user @username</code>).`,
        { parse_mode: 'HTML' }
      );
    }

    const sub = getSubscriptionStatus(client.id);
    const payments = getClientPaymentSummary(client.id);
    const freeLimit = getFreeVideosLimit();
    const statusLabel = client.isBanned
      ? `Banned (${escapeHtml(client.banReason || 'Blocked by admin')})`
      : (client.isActive === false ? 'Inactive / Blocked Bot' : 'Active');

    const planLabel = sub.isSubscribed
      ? (sub.isAdmin ? 'Admin Access' : `Premium (${sub.remainingHours}h left, expires ${new Date(sub.expiresAt).toLocaleString()})`)
      : `Free (${client.freeVideosUsed || 0}/${freeLimit} used today — resets 12:00 AM)`;

    const fullName = [client.firstName, client.lastName].filter(Boolean).join(' ') || 'User';
    const userHandle = client.username || 'No username';

    const profileMsg = `
<b>Client Profile</b>

• <b>Name:</b> <a href="tg://user?id=${client.id}">${escapeHtml(fullName)}</a>
• <b>Username:</b> ${escapeHtml(userHandle)}
• <b>User ID:</b> <code>${client.id}</code>
• <b>Account Status:</b> ${statusLabel}
• <b>Plan:</b> ${planLabel}
• <b>Videos Watched:</b> ${client.videosReceived || 0}
• <b>Stars Paid:</b> ${payments.totalStars} XTR (${payments.paidOrders} paid, ${payments.giftOrders} gifts)
• <b>First Seen:</b> ${client.firstSeen ? new Date(client.firstSeen).toLocaleString() : 'N/A'}
• <b>Last Active:</b> ${client.lastSeen ? new Date(client.lastSeen).toLocaleString() : 'N/A'}
• <b>Last Video:</b> ${client.lastVideoAt ? new Date(client.lastVideoAt).toLocaleString() : 'Never'}
`.trim();

    const actionRow = [
      Markup.button.callback('Message User', `admin_reply_${client.id}`),
      Markup.button.callback('Grant 1d VIP', `admin_grant1d_${client.id}`)
    ];
    const modRow = client.isBanned
      ? [Markup.button.callback('Unban User', `admin_unban_${client.id}`)]
      : [Markup.button.callback('Ban User', `admin_ban_${client.id}`)];

    await ctx.reply(profileMsg, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([actionRow, modRow])
    });
  };

  bot.command(['user', 'client', 'profile'], async (ctx) => {
    const arg = ctx.message.text.replace(/^\/(user|client|profile)(@\w+)?\s*/i, '').trim();
    if (!arg) {
      // No argument: show the caller's own profile!
      return showUserStats(ctx);
    }
    if (!isAdmin(ctx)) {
      return showUserStats(ctx);
    }
    return showClientProfile(ctx, arg);
  });

  bot.action(/^admin_profile_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    await showClientProfile(ctx, ctx.match[1]);
  });

  bot.action(/^admin_grant1d_(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    const targetId = ctx.match[1];
    const sub = activateSubscription(targetId, {
      plan: '1_day_gift',
      durationMs: 24 * 60 * 60 * 1000,
      starsPaid: 0,
      chargeId: `admin_gift_${targetId}_${Date.now()}`
    });
    if (!sub) {
      return ctx.answerCbQuery('Client not found');
    }
    await ctx.answerCbQuery('Granted 1-day VIP!');
    await ctx.reply(`Granted <b>1 day VIP</b> to <code>${targetId}</code>. Expires: ${new Date(sub.expiresAt).toLocaleString()}`, { parse_mode: 'HTML' });
    await bot.telegram.sendMessage(
      targetId,
      `<b>Premium Pass Activated</b>\n\nAn administrator has granted you a <b>1-Day Premium Pass</b>.\nValid until: ${new Date(sub.expiresAt).toLocaleString()}`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('Watch Video', 'action_random_video')]])
      }
    ).catch(() => {});
  });

  // Live Firestore Settings UI (NO restart needed!)
  const showLiveSettings = async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');
    const s = getBotSettings();
    const msg = `
<b>Live Firestore Settings (No Restart Required)</b>

• <b>adminChatId:</b> <code>${escapeHtml(s.adminChatId || 'Not set')}</code>
• <b>channelId:</b> <code>${escapeHtml(s.channelId || 'Not set')}</code>
• <b>stars1DayPrice:</b> <code>${s.stars1DayPrice}</code> XTR
• <b>freeVideosLimit:</b> <code>${s.freeVideosLimit}</code> / day (resets 12:00 AM)
• <b>dailyResetTimezone:</b> <code>${escapeHtml(s.dailyResetTimezone || 'Asia/Kolkata')}</code>
• <b>autoSendOnStart:</b> <code>${s.autoSendOnStart}</code>
• <b>protectFreeVideos:</b> <code>${s.protectFreeVideos}</code>
• <b>rateLimitSeconds:</b> <code>${s.rateLimitSeconds}</code>s
• <b>expiryRemindersEnabled:</b> <code>${s.expiryRemindersEnabled}</code>

<b>Rewarded Ads (Mini App):</b>
• <b>adsEnabled:</b> <code>${s.adsEnabled}</code>
• <b>adProvider:</b> <code>${escapeHtml(s.adProvider)}</code> (test | adsgram | monetag)
• <b>adBlockId:</b> <code>${escapeHtml(s.adBlockId || 'Not set')}</code>
• <b>bonusVideosPerAd:</b> <code>${s.bonusVideosPerAd}</code>
• <b>maxAdRewardsPerDay:</b> <code>${s.maxAdRewardsPerDay}</code>
• <b>adCooldownSeconds:</b> <code>${s.adCooldownSeconds}</code>s
• <b>adTestDurationSeconds:</b> <code>${s.adTestDurationSeconds}</code>s
• <b>miniAppUrl:</b> <code>${escapeHtml(s.miniAppUrl)}</code>

<b>Update instantly:</b>
<code>/set stars1DayPrice 20</code>
<code>/set freeVideosLimit 3</code>
<code>/set adProvider adsgram</code>
<code>/set adBlockId 1234</code>
<code>/set bonusVideosPerAd 3</code>
<code>/set maxAdRewardsPerDay 5</code>

<i>You can also edit these directly in Firebase Console under <code>settings/bot</code> — changes apply live.</i>
`.trim();

    await ctx.reply(msg, { parse_mode: 'HTML' });
  };

  bot.command(['settings', 'config'], showLiveSettings);
  bot.action('admin_settings', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    await showLiveSettings(ctx);
  });

  bot.command('set', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');
    const parts = ctx.message.text.split(' ').filter(Boolean);
    const key = parts[1];
    const value = parts.slice(2).join(' ');

    const allowedKeys = [
      'adminChatId',
      'channelId',
      'autoSendOnStart',
      'stars1DayPrice',
      'freeVideosLimit',
      'protectFreeVideos',
      'rateLimitSeconds',
      'expiryRemindersEnabled',
      'adsEnabled',
      'adProvider',
      'adBlockId',
      'bonusVideosPerAd',
      'maxAdRewardsPerDay',
      'adCooldownSeconds',
      'adTestDurationSeconds',
      'miniAppUrl',
      'dailyResetTimezone'
    ];

    if (!key || value === '' || !allowedKeys.includes(key)) {
      return ctx.reply(
        `Usage: <code>/set &lt;key&gt; &lt;value&gt;</code>\n` +
        `Allowed keys: <code>${allowedKeys.join(', ')}</code>`,
        { parse_mode: 'HTML' }
      );
    }

    const updated = updateBotSettings({ [key]: value });
    return ctx.reply(
      `Updated <b>${escapeHtml(key)}</b> to <code>${escapeHtml(String(updated[key]))}</code> in Firestore.\nApplied immediately — no restart needed.`,
      { parse_mode: 'HTML' }
    );
  });

  // Admin list clients (sorted by most recently seen, clickable profile buttons)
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
    let text = `<b>Clients (${clients.length})</b>\n\n`;
    const profileButtons = [];
    let row = [];

    clients.slice(0, 20).forEach((c, i) => {
      const isVip = c.subscription?.expiresAt && new Date(c.subscription.expiresAt).getTime() > now;
      const tag = c.isBanned ? '[BAN]' : (isVip ? '[VIP]' : '[FREE]');
      const safeName = escapeHtml(c.firstName || 'User');
      const safeUser = c.username ? ` (${escapeHtml(c.username)})` : '';
      text += `${i + 1}. ${tag} <b>${safeName}</b>${safeUser} — <code>${c.id}</code> (Videos: ${c.videosReceived || 0})\n`;

      if (i < 8) {
        const label = `${(c.firstName || String(c.id)).slice(0, 12)} Profile`;
        row.push(Markup.button.callback(label, `admin_profile_${c.id}`));
        if (row.length === 2) {
          profileButtons.push(row);
          row = [];
        }
      }
    });
    if (row.length > 0) profileButtons.push(row);

    if (clients.length > 20) {
      text += `\n<i>...and ${clients.length - 20} more clients.</i>`;
    }
    text += `\n\n<i>Send <code>/user &lt;@username or user_id&gt;</code> to view full profile &amp; actions.</i>`;

    await ctx.reply(text, {
      parse_mode: 'HTML',
      ...(profileButtons.length > 0 ? Markup.inlineKeyboard(profileButtons) : {})
    });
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

  // List joined channels & groups (excludes private DMs) with direct access, post & management controls
  const showJoinedChannels = async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('Admin only.');

    const channels = getChannels()
      .filter(c => c.type !== 'private')
      .sort((a, b) => {
        const rank = { active: 0, pending: 1, disconnected: 2, left: 3 };
        return (rank[a.status] ?? 4) - (rank[b.status] ?? 4);
      });

    if (channels.length === 0) {
      return ctx.reply('<b>No channels or groups registered yet.</b>\n\nAdd the bot to your channel or group as Admin, then use /channels to connect it.', { parse_mode: 'HTML' });
    }

    let text = `<b>Connected Channels &amp; Groups (${channels.length})</b>\n\n`;
    const inlineButtons = [];

    channels.slice(0, 15).forEach((c, index) => {
      const isApproved = c.status === 'active';
      const statusLabel = isApproved ? 'Connected (Active)' : (c.status === 'pending' ? 'Pending Approval' : (c.status === 'left' ? 'Left / Removed' : 'Disconnected'));
      const usernameText = c.username ? `@${c.username.replace(/^@/, '')}` : 'Private';
      const membersText = c.memberCount ? ` | Members: ${c.memberCount}` : '';
      const openUrl = c.username
        ? `https://t.me/${c.username.replace(/^@/, '')}`
        : (c.inviteLink || null);

      text += `${index + 1}. <b>${escapeHtml(c.title)}</b> [<code>${c.type || 'channel'}</code>]\n`;
      text += `   • <b>ID:</b> <code>${c.id}</code> | ${usernameText}${membersText}\n`;
      text += `   • <b>Status:</b> ${statusLabel} | Videos: ${c.videosCount || 0}\n`;
      if (openUrl) text += `   • <b>Link:</b> ${openUrl}\n`;
      text += `\n`;

      const shortTitle = (c.title || 'Chat').slice(0, 12);
      const row = [];
      if (openUrl) {
        row.push(Markup.button.url(`Open`, openUrl));
      }
      if (isApproved) {
        row.push(Markup.button.callback(`Post Here`, `admin_post_to_chat_${c.id}`));
        row.push(Markup.button.callback(`Disconnect`, `admin_disconnect_channel_${c.id}`));
      } else if (c.status !== 'left') {
        row.push(Markup.button.callback(`Connect: ${shortTitle}`, `admin_connect_channel_${c.id}`));
        row.push(Markup.button.callback(`Leave`, `admin_leave_channel_${c.id}`));
      }
      if (row.length > 0) inlineButtons.push(row);
    });

    text += `<b>Commands:</b> <code>/connect_channel &lt;id&gt;</code> • <code>/disconnect_channel &lt;id&gt;</code> • <code>/leave_channel &lt;id&gt;</code>`;

    inlineButtons.push([
      Markup.button.callback('Refresh Live Info', 'admin_sync_channels_meta'),
      Markup.button.callback('Broadcast to All Chats', 'admin_prompt_bcast_message')
    ]);

    await ctx.reply(text, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...Markup.inlineKeyboard(inlineButtons)
    });
  };

  bot.command(['channels', 'channel_list', 'manage_channels'], showJoinedChannels);

  bot.action('admin_list_channels', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    await showJoinedChannels(ctx);
  });

  bot.action('admin_sync_channels_meta', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery('Refreshing live chat info...');
    const chats = getChannels().filter(c => c.type !== 'private' && c.status !== 'left');
    for (const ch of chats) {
      try {
        const info = await bot.telegram.getChat(ch.id);
        let memberCount = ch.memberCount ?? null;
        try {
          memberCount = await bot.telegram.getChatMemberCount(ch.id);
        } catch {}
        let inviteLink = ch.inviteLink || info.invite_link || null;
        if (!info.username && !inviteLink) {
          try {
            inviteLink = await bot.telegram.exportChatInviteLink(ch.id);
          } catch {}
        }
        updateChannelMetadata(ch.id, {
          title: info.title || ch.title,
          username: info.username ? `@${info.username}` : '',
          type: info.type || ch.type,
          memberCount,
          inviteLink
        });
      } catch (err) {
        console.warn(`[ChannelMeta] Failed refreshing ${ch.id}:`, err.message);
      }
    }
    await showJoinedChannels(ctx);
  });

  bot.action(/^admin_post_to_chat_(-?\d+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Unauthorized');
    await ctx.answerCbQuery();
    await promptAdminBroadcastMessage(ctx, ctx.match[1]);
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
