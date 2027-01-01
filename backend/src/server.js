import express from 'express';
import cors from 'cors';
import {
  getClients,
  getStats,
  activateSubscription,
  getSubscriptionStatus,
  getRevenueAnalytics,
  getBotSettings,
  updateBotSettings,
  getConfiguredChannelId,
  findClientByIdentifier,
  getClientPaymentSummary,
  getAdRewardStatus,
  registerClient
} from './storage.js';
import { Markup } from 'telegraf';
import { renderRewardPage } from './rewardPage.js';
import {
  verifyTelegramInitData,
  createAdSession,
  completeAdSession
} from './adRewardService.js';
import { sendVideoToClient, broadcastVideo, getVideoConfig, setVideoConfig } from './videoManager.js';
import {
  getChannelVideos,
  getChannelVideoCount,
  addChannelVideo,
  sendRandomVideoToClient,
  broadcastRandomVideo,
  clearChannelVideos
} from './channelManager.js';
import { isFirestoreEnabled, getFirestoreStatus } from './firebase.js';
import { renderHealthPage } from './healthPage.js';
import { getChannels, getChannel, setChannelStatus } from './channelRegistry.js';
import { broadcastMessageToAll } from './broadcastManager.js';
import { getCollectionCount } from './collectionManager.js';

export function createServer(bot) {
  const app = express();

  app.use(cors());
  app.use(express.json());

  // Compile unified health data
  const getHealthData = () => {
    const memory = process.memoryUsage();
    const allChannels = getChannels();
    const activeChannels = allChannels.filter(c => c.status === 'active');
    const pendingChannels = allChannels.filter(c => c.status === 'pending');

    return {
      status: 'healthy',
      service: 'TellMan Telegram Channel Random Video Bot',
      version: '1.3.0',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      botInfo: {
        status: 'online',
        username: bot?.botInfo?.username || 'chugan_video_bot',
        firstName: bot?.botInfo?.first_name || 'Chugan bot',
        id: bot?.botInfo?.id || '6557438353',
        channelId: getConfiguredChannelId() || '-1003865751619'
      },
      database: getFirestoreStatus(),
      channelVideosCount: getChannelVideoCount(),
      collectionsCount: getCollectionCount(),
      channels: {
        total: allChannels.length,
        active: activeChannels.length,
        pending: pendingChannels.length,
        list: allChannels
      },
      stats: getStats(),
      revenue: getRevenueAnalytics(),
      settings: getBotSettings(),
      serverEnv: {
        port: process.env.PORT || 3001,
        nodeVersion: process.version,
        memoryRss: `${Math.round(memory.rss / 1024 / 1024)} MB`,
        memoryHeap: `${Math.round(memory.heapUsed / 1024 / 1024)} MB`,
        environment: process.env.NODE_ENV || 'production'
      }
    };
  };

  // Dedicated Web Interface & API for Health Checks (e.g. tellman.onrender.com/health)
  app.get('/health', (req, res) => {
    const data = getHealthData();

    // If client explicitly requests JSON (API client, curl, uptime monitor)
    if (req.query.format === 'json' || req.query.json === '1' || (req.headers.accept && req.headers.accept.includes('application/json') && !req.headers.accept.includes('text/html'))) {
      return res.json(data);
    }

    // Default to rich Web Interface Dashboard
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderHealthPage(data));
  });

  // Root endpoint: Serves web interface if requested in browser, or JSON summary
  app.get('/', (req, res) => {
    const data = getHealthData();
    if (req.accepts('html') && req.query.format !== 'json') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(renderHealthPage(data));
    }
    res.json(data);
  });

  // Get bot statistics
  app.get('/api/stats', (req, res) => {
    res.json({
      ...getStats(),
      channelVideosCount: getChannelVideoCount(),
      revenue: getRevenueAnalytics(),
      settings: getBotSettings()
    });
  });

  // Get revenue & payment analytics
  app.get('/api/revenue', (req, res) => {
    res.json(getRevenueAnalytics());
  });

  // Telegram Mini App: Rewarded Ads Page (GET /reward)
  app.get('/reward', (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(renderRewardPage(getBotSettings()));
  });

  // Helper to resolve bot token for Telegram initData HMAC verification
  const getVerificationToken = () => {
    return bot?.telegram?.token || process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '';
  };

  // Rewarded Ads API: Get verified user reward status
  app.post('/api/ads/status', (req, res) => {
    const verification = verifyTelegramInitData(req.body?.initData, getVerificationToken());
    if (!verification.valid) {
      return res.status(401).json({ ok: false, error: verification.error });
    }
    registerClient(verification.user);
    return res.json({
      ok: true,
      user: { id: verification.user.id, firstName: verification.user.first_name || '' },
      status: getAdRewardStatus(verification.user.id)
    });
  });

  // Rewarded Ads API: Start a one-time ad viewing session
  app.post('/api/ads/start', (req, res) => {
    const verification = verifyTelegramInitData(req.body?.initData, getVerificationToken());
    if (!verification.valid) {
      return res.status(401).json({ ok: false, error: verification.error });
    }
    registerClient(verification.user);
    const session = createAdSession(verification.user.id);
    if (!session.ok) {
      return res.status(400).json(session);
    }
    return res.json(session);
  });

  // Rewarded Ads API: Verify completion of ad session and grant bonus videos
  app.post('/api/ads/complete', async (req, res) => {
    const verification = verifyTelegramInitData(req.body?.initData, getVerificationToken());
    if (!verification.valid) {
      return res.status(401).json({ ok: false, error: verification.error });
    }
    const result = completeAdSession(verification.user.id, req.body?.sessionId);
    if (!result.ok) {
      return res.status(400).json(result);
    }

    if (result.syncPromise) {
      await result.syncPromise.catch(() => {});
    }

    // Notify user inside Telegram chat with a quick button to watch right away
    if (bot?.telegram?.sendMessage) {
      bot.telegram.sendMessage(
        verification.user.id,
        `<b>Ad Reward Added</b>\n\n` +
        `You earned <b>+${result.awarded} bonus video${result.awarded === 1 ? '' : 's'}</b>.\n` +
        `• <b>Bonus Balance:</b> ${result.bonusVideos} video${result.bonusVideos === 1 ? '' : 's'}\n` +
        `• <b>Ad Rewards Today:</b> ${result.adRewardsToday} / ${result.status.maxPerDay}\n\n` +
        `Tap below to watch now:`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('Watch Video Now', 'action_random_video')]
          ])
        }
      ).catch(() => {});
    }

    const { syncPromise, ...publicResult } = result;
    return res.json(publicResult);
  });

  // Get live bot settings (Firestore-backed, hot-reloaded)
  app.get('/api/settings', (req, res) => {
    res.json(getBotSettings());
  });

  // Update live bot settings in Firestore (no restart needed)
  app.post('/api/settings', (req, res) => {
    const allowed = [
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
    const patch = {};
    for (const key of allowed) {
      if (req.body?.[key] !== undefined) {
        patch[key] = req.body[key];
      }
    }
    const updated = updateBotSettings(patch);
    res.json({ success: true, settings: updated });
  });

  // Lookup client profile by user ID or @username
  app.get('/api/clients/:identifier', (req, res) => {
    const client = findClientByIdentifier(req.params.identifier);
    if (!client) {
      return res.status(404).json({ error: 'Client not found' });
    }
    res.json({
      client,
      payments: getClientPaymentSummary(client.id),
      subscriptionStatus: getSubscriptionStatus(client.id)
    });
  });

  // Get registered clients
  app.get('/api/clients', (req, res) => {
    const activeOnly = req.query.active === 'true';
    const clients = getClients(activeOnly);
    res.json({
      total: clients.length,
      clients
    });
  });

  // Get client subscription status
  app.get('/api/subscription/:chatId', (req, res) => {
    const { chatId } = req.params;
    const status = getSubscriptionStatus(chatId);
    res.json(status);
  });

  // Activate client subscription (API or webhook)
  app.post('/api/subscription/activate', (req, res) => {
    const { chatId, days = 1, starsPaid = 0, chargeId = 'api' } = req.body;
    if (!chatId) {
      return res.status(400).json({ error: 'Missing chatId' });
    }

    const durationMs = parseInt(days, 10) * 24 * 60 * 60 * 1000;
    const sub = activateSubscription(chatId, {
      plan: `${days}_day`,
      durationMs,
      starsPaid,
      chargeId
    });

    if (!sub) {
      return res.status(404).json({ error: 'Client not found. Client must start the bot first.' });
    }

    res.json({ success: true, subscription: sub });
  });

  // Get registered channels & groups with details and statuses
  app.get('/api/channels', (req, res) => {
    const status = req.query.status;
    const channels = getChannels(status);
    res.json({
      total: channels.length,
      channels
    });
  });

  // Manually connect/approve a channel or group
  app.post('/api/channels/:id/connect', (req, res) => {
    const { id } = req.params;
    const ch = setChannelStatus(id, 'active');
    res.json({ success: true, message: `Channel ${id} connected`, channel: ch });
  });

  // Manually disconnect a channel or group
  app.post('/api/channels/:id/disconnect', (req, res) => {
    const { id } = req.params;
    const ch = setChannelStatus(id, 'disconnected');
    res.json({ success: true, message: `Channel ${id} disconnected`, channel: ch });
  });

  // Get channel video catalog
  app.get('/api/channel-videos', (req, res) => {
    const videos = getChannelVideos();
    res.json({
      total: videos.length,
      videos
    });
  });

  // Send a random channel video to a client
  app.post('/api/send-random-video', async (req, res) => {
    const { chatId, caption } = req.body;
    if (!chatId) {
      return res.status(400).json({ error: 'Missing required field: chatId' });
    }

    try {
      const result = await sendRandomVideoToClient(bot, chatId, { customCaption: caption });
      if (result.success) {
        return res.json({ success: true, message: `Random video sent to ${chatId}`, result });
      } else {
        return res.status(500).json({ success: false, error: result.error });
      }
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Broadcast custom announcement/media to users, connected channels/groups, or everywhere
  app.post('/api/broadcast-message', async (req, res) => {
    const { message, parseMode = 'HTML', includeAdmin = false, segment = 'all', targetChatId = null } = req.body;
    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: 'Missing required field: message' });
    }

    try {
      const summary = await broadcastMessageToAll(
        bot,
        { text: String(message) },
        { parseMode, includeAdmin: Boolean(includeAdmin), segment, targetChatId }
      );
      return res.json({ success: true, broadcastSummary: summary });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Broadcast random channel video to all clients
  app.post('/api/broadcast-random-video', async (req, res) => {
    const { caption, clientIds: targetIds } = req.body;
    const clients = getClients(true);
    const clientIds = (Array.isArray(targetIds) && targetIds.length > 0)
      ? targetIds
      : clients.map(c => c.id);

    if (clientIds.length === 0) {
      return res.status(400).json({ error: 'No active clients found to broadcast to.' });
    }

    try {
      const result = await broadcastRandomVideo(bot, clientIds, { customCaption: caption });
      return res.json({ success: true, broadcastSummary: result });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Manually add video to channel catalog
  app.post('/api/add-channel-video', (req, res) => {
    const { fileId, channelId, messageId, caption } = req.body;
    if (!fileId && (!channelId || !messageId)) {
      return res.status(400).json({ error: 'Provide either fileId, or channelId with messageId' });
    }

    const result = addChannelVideo({
      fileId,
      channelId,
      messageId,
      caption,
      sourceType: 'api'
    });

    res.json({ success: true, result });
  });

  // Clear channel catalog
  app.post('/api/clear-channel-videos', (req, res) => {
    clearChannelVideos();
    res.json({ success: true, message: 'Channel catalog cleared.' });
  });

  // Send video to a specific client (direct)
  app.post('/api/send-video', async (req, res) => {
    const { chatId, caption, videoUrl, videoPath, fileId } = req.body;

    if (!chatId) {
      return res.status(400).json({ error: 'Missing required field: chatId' });
    }

    let customOptions = {};
    if (caption) customOptions.caption = caption;

    if (fileId) {
      customOptions.type = 'file_id';
      customOptions.source = fileId;
    } else if (videoUrl) {
      customOptions.type = 'url';
      customOptions.source = videoUrl;
    } else if (videoPath) {
      customOptions.type = 'local';
      customOptions.source = videoPath;
    }

    try {
      const result = await sendVideoToClient(bot, chatId, customOptions);
      if (result.success) {
        return res.json({ success: true, message: `Video sent to chat ${chatId}`, result });
      } else {
        return res.status(500).json({ success: false, error: result.error });
      }
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Broadcast video to all registered clients
  app.post('/api/broadcast-video', async (req, res) => {
    const { caption, videoUrl, videoPath, fileId, clientIds: targetIds } = req.body;

    const clients = getClients(true);
    const clientIds = (Array.isArray(targetIds) && targetIds.length > 0)
      ? targetIds
      : clients.map(c => c.id);

    if (clientIds.length === 0) {
      return res.status(400).json({ error: 'No active clients found to broadcast to.' });
    }

    let customOptions = {};
    if (caption) customOptions.caption = caption;

    if (fileId) {
      customOptions.type = 'file_id';
      customOptions.source = fileId;
    } else if (videoUrl) {
      customOptions.type = 'url';
      customOptions.source = videoUrl;
    } else if (videoPath) {
      customOptions.type = 'local';
      customOptions.source = videoPath;
    }

    try {
      const result = await broadcastVideo(bot, clientIds, customOptions);
      return res.json({
        success: true,
        broadcastSummary: result
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  return app;
}
