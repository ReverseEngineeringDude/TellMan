import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getFirestoreDb, isFirestoreEnabled } from './firebase.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.join(__dirname, '../data');
const CLIENTS_FILE = path.join(DATA_DIR, 'clients.json');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const PAYMENTS_FILE = path.join(DATA_DIR, 'payments.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

function getEnvFallbackSettings() {
  const rawFree = process.env.FREE_VIDEOS_LIMIT;
  const parsedFree = rawFree !== undefined && rawFree !== '' ? parseInt(rawFree, 10) : 1;
  const rawPrice = process.env.STARS_1DAY_PRICE;
  const parsedPrice = rawPrice !== undefined && rawPrice !== '' ? parseInt(rawPrice, 10) : 50;
  const rawRate = process.env.RATE_LIMIT_SECONDS;
  const parsedRate = rawRate !== undefined && rawRate !== '' ? parseInt(rawRate, 10) : 3;

  return {
    adminChatId: process.env.ADMIN_CHAT_ID ? String(process.env.ADMIN_CHAT_ID).trim() : '',
    channelId: (process.env.CHANNEL_ID || process.env.TELEGRAM_CHANNEL || '').trim(),
    autoSendOnStart: process.env.AUTO_SEND_ON_START === 'true',
    stars1DayPrice: Number.isNaN(parsedPrice) ? 50 : parsedPrice,
    freeVideosLimit: Number.isNaN(parsedFree) ? 1 : parsedFree,
    protectFreeVideos: process.env.PROTECT_FREE_VIDEOS !== 'false',
    rateLimitSeconds: parseInt(process.env.RATE_LIMIT_SECONDS || '3', 10),
    expiryRemindersEnabled: process.env.EXPIRY_REMINDERS_ENABLED !== 'false',
    // Rewarded Ads Mini App settings (Testing Phase defaults)
    adsEnabled: process.env.ADS_ENABLED !== 'false',
    adProvider: (process.env.AD_PROVIDER || 'test').trim().toLowerCase(),
    adBlockId: (process.env.AD_BLOCK_ID || '').trim(),
    bonusVideosPerAd: parseInt(process.env.BONUS_VIDEOS_PER_AD || '2', 10),
    maxAdRewardsPerDay: parseInt(process.env.MAX_AD_REWARDS_PER_DAY || '5', 10),
    adCooldownSeconds: parseInt(process.env.AD_COOLDOWN_SECONDS || '30', 10),
    adTestDurationSeconds: parseInt(process.env.AD_TEST_DURATION_SECONDS || '5', 10),
    miniAppUrl: (process.env.MINI_APP_URL || process.env.PUBLIC_URL || 'https://tellman.onrender.com').trim().replace(/\/+$/, ''),
    dailyResetTimezone: (process.env.DAILY_RESET_TIMEZONE || 'Asia/Kolkata').trim()
  };
}

function getValidTimezone(tz) {
  const candidate = String(tz || 'Asia/Kolkata').trim() || 'Asia/Kolkata';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'Asia/Kolkata';
  }
}

function normalizeSettings(raw = {}) {
  const base = getEnvFallbackSettings();
  const merged = { ...base, ...raw };

  const freeNum = parseInt(merged.freeVideosLimit, 10);
  const priceNum = parseInt(merged.stars1DayPrice, 10);
  const rateNum = parseInt(merged.rateLimitSeconds, 10);
  const bonusNum = parseInt(merged.bonusVideosPerAd, 10);
  const maxAdsNum = parseInt(merged.maxAdRewardsPerDay, 10);
  const adCooldownNum = parseInt(merged.adCooldownSeconds, 10);
  const adDurationNum = parseInt(merged.adTestDurationSeconds, 10);
  const rawProvider = String(merged.adProvider || 'test').trim().toLowerCase();
  const validProvider = ['test', 'adsgram', 'monetag'].includes(rawProvider) ? rawProvider : 'test';

  return {
    ...merged,
    adminChatId: merged.adminChatId !== undefined && merged.adminChatId !== null ? String(merged.adminChatId).trim() : '',
    channelId: merged.channelId !== undefined && merged.channelId !== null ? String(merged.channelId).trim() : '',
    autoSendOnStart: merged.autoSendOnStart === true || merged.autoSendOnStart === 'true',
    stars1DayPrice: Number.isNaN(priceNum) ? 50 : Math.max(1, priceNum),
    freeVideosLimit: Number.isNaN(freeNum) ? 1 : Math.max(0, freeNum),
    protectFreeVideos: !(merged.protectFreeVideos === false || merged.protectFreeVideos === 'false'),
    rateLimitSeconds: Number.isNaN(rateNum) ? 3 : Math.max(0, rateNum),
    expiryRemindersEnabled: !(merged.expiryRemindersEnabled === false || merged.expiryRemindersEnabled === 'false'),
    adsEnabled: !(merged.adsEnabled === false || merged.adsEnabled === 'false'),
    adProvider: validProvider,
    adBlockId: merged.adBlockId !== undefined && merged.adBlockId !== null ? String(merged.adBlockId).trim() : '',
    bonusVideosPerAd: Number.isNaN(bonusNum) ? 2 : Math.max(1, bonusNum),
    maxAdRewardsPerDay: Number.isNaN(maxAdsNum) ? 5 : Math.max(0, maxAdsNum),
    adCooldownSeconds: Number.isNaN(adCooldownNum) ? 30 : Math.max(0, adCooldownNum),
    adTestDurationSeconds: Number.isNaN(adDurationNum) ? 5 : Math.min(60, Math.max(3, adDurationNum)),
    miniAppUrl: String(merged.miniAppUrl || 'https://tellman.onrender.com').trim().replace(/\/+$/, ''),
    dailyResetTimezone: getValidTimezone(merged.dailyResetTimezone)
  };
}

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Initial storage files if not existing
if (!fs.existsSync(CLIENTS_FILE)) {
  fs.writeFileSync(CLIENTS_FILE, JSON.stringify({}, null, 2));
}

if (!fs.existsSync(STATS_FILE)) {
  fs.writeFileSync(STATS_FILE, JSON.stringify({ videosSent: 0, broadcastsSent: 0 }, null, 2));
}

if (!fs.existsSync(PAYMENTS_FILE)) {
  fs.writeFileSync(PAYMENTS_FILE, JSON.stringify({}, null, 2));
}

if (!fs.existsSync(SETTINGS_FILE)) {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(getEnvFallbackSettings(), null, 2));
}

function readJsonFile(filePath, defaultValue) {
  try {
    if (!fs.existsSync(filePath)) return defaultValue;
    const data = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(data);
  } catch (err) {
    console.error(`Error reading ${filePath}:`, err.message);
    return defaultValue;
  }
}

function writeJsonFile(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
  } catch (err) {
    console.error(`Error writing ${filePath}:`, err.message);
  }
}

/**
 * Pick the better subscription record (prefer active & later expiration)
 */
function pickBestSubscription(subA, subB) {
  if (!subA && !subB) return null;
  if (!subA) return subB;
  if (!subB) return subA;

  const expA = subA.expiresAt ? new Date(subA.expiresAt).getTime() : 0;
  const expB = subB.expiresAt ? new Date(subB.expiresAt).getTime() : 0;
  return expA >= expB ? subA : subB;
}

function pickEarlierDate(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return new Date(a).getTime() <= new Date(b).getTime() ? a : b;
}

function pickLaterDate(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return new Date(a).getTime() >= new Date(b).getTime() ? a : b;
}

/**
 * Atomically merge ad-reward bonus balance & daily counters by updatedAt timestamp
 */
function mergeAdRewardState(remote = {}, local = {}) {
  const remoteMs = remote.adRewardUpdatedAt ? new Date(remote.adRewardUpdatedAt).getTime() : 0;
  const localMs = local.adRewardUpdatedAt ? new Date(local.adRewardUpdatedAt).getTime() : 0;

  if (localMs > remoteMs) {
    return {
      bonusVideos: Math.max(0, Number(local.bonusVideos) || 0),
      adRewardsToday: Math.max(0, Number(local.adRewardsToday) || 0),
      adRewardWindowStart: local.adRewardWindowStart || null,
      lastAdRewardAt: local.lastAdRewardAt || null,
      totalAdRewardsEarned: Math.max(Number(remote.totalAdRewardsEarned) || 0, Number(local.totalAdRewardsEarned) || 0),
      adRewardUpdatedAt: local.adRewardUpdatedAt
    };
  }
  if (remoteMs > localMs) {
    return {
      bonusVideos: Math.max(0, Number(remote.bonusVideos) || 0),
      adRewardsToday: Math.max(0, Number(remote.adRewardsToday) || 0),
      adRewardWindowStart: remote.adRewardWindowStart || null,
      lastAdRewardAt: remote.lastAdRewardAt || null,
      totalAdRewardsEarned: Math.max(Number(remote.totalAdRewardsEarned) || 0, Number(local.totalAdRewardsEarned) || 0),
      adRewardUpdatedAt: remote.adRewardUpdatedAt
    };
  }
  return {
    bonusVideos: Math.max(Number(remote.bonusVideos) || 0, Number(local.bonusVideos) || 0),
    adRewardsToday: Math.max(Number(remote.adRewardsToday) || 0, Number(local.adRewardsToday) || 0),
    adRewardWindowStart: remote.adRewardWindowStart || local.adRewardWindowStart || null,
    lastAdRewardAt: pickLaterDate(remote.lastAdRewardAt, local.lastAdRewardAt),
    totalAdRewardsEarned: Math.max(Number(remote.totalAdRewardsEarned) || 0, Number(local.totalAdRewardsEarned) || 0),
    adRewardUpdatedAt: pickLaterDate(remote.adRewardUpdatedAt, local.adRewardUpdatedAt)
  };
}

/**
 * Atomically merge free-trial cycle fields so a 24h reset or newer cycle
 * is NEVER overwritten by stale `freeVideosUsed` or an older `freeTrialWindowStart` from Firestore.
 */
function mergeFreeTrialState(remote = {}, local = {}) {
  const remoteUpdatedMs = remote.freeTrialUpdatedAt ? new Date(remote.freeTrialUpdatedAt).getTime() : 0;
  const localUpdatedMs = local.freeTrialUpdatedAt ? new Date(local.freeTrialUpdatedAt).getTime() : 0;

  if (remoteUpdatedMs || localUpdatedMs) {
    if (localUpdatedMs > remoteUpdatedMs) {
      return {
        freeVideosUsed: local.freeVideosUsed || 0,
        freeTrialWindowStart: local.freeTrialWindowStart || null,
        freeTrialUpdatedAt: local.freeTrialUpdatedAt
      };
    }
    if (remoteUpdatedMs > localUpdatedMs) {
      return {
        freeVideosUsed: remote.freeVideosUsed || 0,
        freeTrialWindowStart: remote.freeTrialWindowStart || null,
        freeTrialUpdatedAt: remote.freeTrialUpdatedAt
      };
    }
  }

  const remoteStartMs = remote.freeTrialWindowStart ? new Date(remote.freeTrialWindowStart).getTime() : 0;
  const localStartMs = local.freeTrialWindowStart ? new Date(local.freeTrialWindowStart).getTime() : 0;

  if (localStartMs > remoteStartMs) {
    return {
      freeVideosUsed: local.freeVideosUsed || 0,
      freeTrialWindowStart: local.freeTrialWindowStart || null,
      freeTrialUpdatedAt: local.freeTrialUpdatedAt || null
    };
  }
  if (remoteStartMs > localStartMs) {
    return {
      freeVideosUsed: remote.freeVideosUsed || 0,
      freeTrialWindowStart: remote.freeTrialWindowStart || null,
      freeTrialUpdatedAt: remote.freeTrialUpdatedAt || null
    };
  }

  return {
    freeVideosUsed: Math.max(remote.freeVideosUsed || 0, local.freeVideosUsed || 0),
    freeTrialWindowStart: remote.freeTrialWindowStart || local.freeTrialWindowStart || null,
    freeTrialUpdatedAt: pickLaterDate(remote.freeTrialUpdatedAt, local.freeTrialUpdatedAt)
  };
}

function syncStatsToFirestore(stats) {
  if (!isFirestoreEnabled()) return;
  const db = getFirestoreDb();
  if (!db) return;

  db.collection('stats')
    .doc('global')
    .set(stats, { merge: true })
    .catch(err => {
      console.error('[FirestoreSyncError] Failed to sync global stats:', err.message);
    });
}

function syncClientToFirestore(clientData) {
  if (!isFirestoreEnabled() || !clientData?.id) return Promise.resolve(false);
  const db = getFirestoreDb();
  if (!db) return Promise.resolve(false);

  const payload = { ...clientData };
  // Protect active cloud subscription from being wiped by null/inactive local cache
  if (!payload.subscription || !payload.subscription.isActive) {
    delete payload.subscription;
  }

  const docRef = db.collection('clients').doc(String(clientData.id));
  return docRef
    .set(payload, { merge: true })
    .then(() => true)
    .catch(async (err) => {
      console.error(`[FirestoreSyncError] Failed to sync client ${clientData.id}, retrying once:`, err.message);
      await new Promise(r => setTimeout(r, 800));
      return docRef.set(payload, { merge: true })
        .then(() => true)
        .catch(retryErr => {
          console.error(`[FirestoreSyncError] Retry failed for client ${clientData.id}:`, retryErr.message);
          return false;
        });
    });
}

function syncPaymentToFirestore(paymentRecord) {
  if (!isFirestoreEnabled() || !paymentRecord?.chargeId) return;
  const db = getFirestoreDb();
  if (!db) return;

  db.collection('payments')
    .doc(String(paymentRecord.chargeId))
    .set(paymentRecord, { merge: true })
    .catch(err => {
      console.error(`[FirestoreSyncError] Failed to sync payment ${paymentRecord.chargeId}:`, err.message);
    });
}

/**
 * Initial load (and bidirectional sync) of ALL clients (free & paid) from Firestore on startup
 */
export async function loadClientsFromFirestore() {
  if (!isFirestoreEnabled()) return;
  const db = getFirestoreDb();
  if (!db) return;

  try {
    const snapshot = await db.collection('clients').get();
    const localClients = readJsonFile(CLIENTS_FILE, {});
    const remoteIds = new Set();

    snapshot.forEach(doc => {
      remoteIds.add(doc.id);
      const remote = doc.data();
      const local = localClients[doc.id] || {};

      const freeTrial = mergeFreeTrialState(remote, local);
      const adState = mergeAdRewardState(remote, local);
      localClients[doc.id] = {
        ...local,
        ...remote,
        id: remote.id ?? local.id ?? doc.id,
        firstName: remote.firstName || local.firstName || '',
        lastName: remote.lastName || local.lastName || '',
        username: remote.username || local.username || '',
        isActive: remote.isActive !== undefined ? remote.isActive : (local.isActive !== false),
        isBanned: remote.isBanned !== undefined ? Boolean(remote.isBanned) : Boolean(local.isBanned),
        bannedAt: remote.bannedAt || local.bannedAt || null,
        banReason: remote.banReason || local.banReason || null,
        reminderState: {
          ...(local.reminderState || {}),
          ...(remote.reminderState || {})
        },
        firstSeen: pickEarlierDate(remote.firstSeen, local.firstSeen),
        lastSeen: pickLaterDate(remote.lastSeen, local.lastSeen),
        freeTrialWindowStart: freeTrial.freeTrialWindowStart,
        freeTrialUpdatedAt: freeTrial.freeTrialUpdatedAt,
        freeVideosUsed: freeTrial.freeVideosUsed,
        bonusVideos: adState.bonusVideos,
        adRewardsToday: adState.adRewardsToday,
        adRewardWindowStart: adState.adRewardWindowStart,
        lastAdRewardAt: adState.lastAdRewardAt,
        totalAdRewardsEarned: adState.totalAdRewardsEarned,
        adRewardUpdatedAt: adState.adRewardUpdatedAt,
        subscription: pickBestSubscription(remote.subscription, local.subscription),
        videosReceived: Math.max(remote.videosReceived || 0, local.videosReceived || 0),
        seenVideos: Array.from(new Set([...(remote.seenVideos || []), ...(local.seenVideos || [])]))
      };
    });

    writeJsonFile(CLIENTS_FILE, localClients);
    console.log(`✅ [Firestore] Synced ${snapshot.size} client(s) from Cloud Firestore (Total local+cloud: ${Object.keys(localClients).length}).`);

    const missingRemote = Object.entries(localClients).filter(([id]) => !remoteIds.has(id));
    if (missingRemote.length > 0) {
      await Promise.all(missingRemote.map(([, client]) => syncClientToFirestore(client)));
      console.log(`✅ [Firestore] Backfilled ${missingRemote.length} local client(s) to Cloud Firestore.`);
    }
  } catch (err) {
    console.error('⚠️ [Firestore] Error syncing clients on boot:', err.message);
  }
}

/**
 * Initial load of global stats from Firestore on startup
 */
export async function loadStatsFromFirestore() {
  if (!isFirestoreEnabled()) return;
  const db = getFirestoreDb();
  if (!db) return;

  try {
    const doc = await db.collection('stats').doc('global').get();
    const remote = doc.exists ? doc.data() : {};
    const local = readJsonFile(STATS_FILE, { videosSent: 0, broadcastsSent: 0 });
    const clients = Object.values(readJsonFile(CLIENTS_FILE, {}));
    const clientVideosSum = clients.reduce((sum, c) => sum + (c.videosReceived || 0), 0);

    const merged = {
      videosSent: Math.max(remote.videosSent || 0, local.videosSent || 0, clientVideosSum),
      broadcastsSent: Math.max(remote.broadcastsSent || 0, local.broadcastsSent || 0),
      totalAdRewards: Math.max(remote.totalAdRewards || 0, local.totalAdRewards || 0),
      totalClients: clients.length,
      lastSentAt: pickLaterDate(remote.lastSentAt, local.lastSentAt)
    };
    writeJsonFile(STATS_FILE, merged);
    syncStatsToFirestore(merged);
    console.log(`✅ [Firestore] Synced global stats from Cloud Firestore (${merged.videosSent} videos sent, ${clients.length} total clients).`);
  } catch (err) {
    console.error('⚠️ [Firestore] Error syncing stats on boot:', err.message);
  }
}

/**
 * Initial load of payment records from Firestore on startup
 */
export async function loadPaymentsFromFirestore() {
  if (!isFirestoreEnabled()) return;
  const db = getFirestoreDb();
  if (!db) return;

  try {
    const snapshot = await db.collection('payments').get();
    const localPayments = readJsonFile(PAYMENTS_FILE, {});
    const remoteIds = new Set();

    snapshot.forEach(doc => {
      remoteIds.add(doc.id);
      localPayments[doc.id] = { ...(localPayments[doc.id] || {}), ...doc.data() };
    });

    writeJsonFile(PAYMENTS_FILE, localPayments);
    console.log(`✅ [Firestore] Synced ${snapshot.size} payment record(s) from Cloud Firestore.`);

    const missingRemote = Object.entries(localPayments).filter(([id]) => !remoteIds.has(id));
    if (missingRemote.length > 0) {
      missingRemote.forEach(([, rec]) => syncPaymentToFirestore(rec));
    }
  } catch (err) {
    console.error('⚠️ [Firestore] Error syncing payments on boot:', err.message);
  }
}

/**
 * Initial load of bot runtime settings from Firestore on startup.
 * Automatically backfills any missing `.env` config keys into Firestore `settings/bot`
 * so editing in Firebase Console later works with zero restarts.
 */
export async function loadSettingsFromFirestore() {
  if (!isFirestoreEnabled()) return;
  const db = getFirestoreDb();
  if (!db) return;

  try {
    const docRef = db.collection('settings').doc('bot');
    const doc = await docRef.get();
    const envDefaults = getEnvFallbackSettings();
    const local = readJsonFile(SETTINGS_FILE, {});
    const remote = doc.exists ? doc.data() : {};

    // Priority: existing Firestore keys > local file > .env fallback
    const merged = normalizeSettings({ ...envDefaults, ...local, ...remote });
    writeJsonFile(SETTINGS_FILE, merged);

    // Ensure all runtime keys exist in Firestore `settings/bot`
    const needsBackfill = !doc.exists || Object.keys(envDefaults).some(k => remote[k] === undefined);
    if (needsBackfill) {
      await docRef.set({ ...merged, updatedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
      console.log('✅ [Firestore] Migrated/backfilled runtime config into Firestore settings/bot.');
    } else {
      console.log(`✅ [Firestore] Synced bot settings from Cloud Firestore (price: ${merged.stars1DayPrice} XTR, freeLimit: ${merged.freeVideosLimit}, protectFreeVideos: ${merged.protectFreeVideos}).`);
    }
  } catch (err) {
    console.error('⚠️ [Firestore] Error syncing settings on boot:', err.message);
  }
}

/**
 * Subscribe to real-time Firestore updates on `settings/bot` so changes take effect
 * instantly without restarting the bot.
 */
export function watchSettingsInFirestore(onChange = null) {
  if (!isFirestoreEnabled()) return null;
  const db = getFirestoreDb();
  if (!db) return null;

  try {
    const unsubscribe = db.collection('settings').doc('bot').onSnapshot(
      (doc) => {
        if (!doc.exists) return;
        const normalized = normalizeSettings(doc.data());
        writeJsonFile(SETTINGS_FILE, normalized);
        if (typeof onChange === 'function') {
          onChange(normalized);
        }
      },
      (err) => {
        console.error('⚠️ [Firestore] Settings live watcher error:', err.message);
      }
    );
    console.log('✅ [Firestore] Live settings watcher active (settings/bot — no restart needed).');
    return unsubscribe;
  } catch (err) {
    console.error('⚠️ [Firestore] Could not start live settings watcher:', err.message);
    return null;
  }
}

export function getBotSettings() {
  const stored = readJsonFile(SETTINGS_FILE, {});
  return normalizeSettings(stored);
}

export function updateBotSettings(patch = {}) {
  const current = getBotSettings();
  const updated = normalizeSettings({
    ...current,
    ...patch,
    updatedAt: new Date().toISOString()
  });
  writeJsonFile(SETTINGS_FILE, updated);

  if (isFirestoreEnabled()) {
    const db = getFirestoreDb();
    db?.collection('settings').doc('bot').set(updated, { merge: true }).catch(err => {
      console.error('[FirestoreSyncError] Failed to sync bot settings:', err.message);
    });
  }

  return updated;
}

export function getAdminChatId() {
  const id = getBotSettings().adminChatId;
  return id ? String(id) : null;
}

export function getConfiguredChannelId() {
  const ch = getBotSettings().channelId;
  return ch ? String(ch) : null;
}

export function getAutoSendOnStart() {
  return Boolean(getBotSettings().autoSendOnStart);
}

export function getStarsPrice() {
  return getBotSettings().stars1DayPrice;
}

export function getFreeVideosLimit() {
  return getBotSettings().freeVideosLimit;
}

/**
 * Register or update ANY client (free or paid) and persist to Cloud Firestore
 */
export function registerClient(user) {
  if (!user || !user.id || user.is_bot) return null;

  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(user.id);
  const existing = clients[idStr];
  const isNewClient = !existing;

  const now = new Date().toISOString();
  clients[idStr] = {
    ...(existing || {}),
    id: user.id,
    firstName: user.first_name || existing?.firstName || '',
    lastName: user.last_name || existing?.lastName || '',
    username: user.username ? `@${user.username.replace(/^@/, '')}` : (existing?.username || ''),
    isActive: true,
    isBanned: Boolean(existing?.isBanned),
    bannedAt: existing?.bannedAt || null,
    banReason: existing?.banReason || null,
    firstSeen: existing?.firstSeen || now,
    lastSeen: now,
    videosReceived: existing?.videosReceived || 0,
    seenVideos: existing?.seenVideos || [],
    subscription: existing?.subscription || null,
    freeVideosUsed: existing?.freeVideosUsed || 0,
    freeTrialWindowStart: existing?.freeTrialWindowStart || null,
    freeTrialUpdatedAt: existing?.freeTrialUpdatedAt || null
  };

  writeJsonFile(CLIENTS_FILE, clients);
  if (isNewClient) {
    syncClientToFirestore(clients[idStr]);
  } else {
    // Only sync profile/heartbeat fields for existing users so we never race-overwrite free-trial reset or video counters
    syncClientToFirestore({
      id: clients[idStr].id,
      firstName: clients[idStr].firstName,
      lastName: clients[idStr].lastName,
      username: clients[idStr].username,
      isActive: true,
      firstSeen: clients[idStr].firstSeen,
      lastSeen: clients[idStr].lastSeen
    });
  }

  if (isNewClient) {
    const stats = readJsonFile(STATS_FILE, { videosSent: 0, broadcastsSent: 0 });
    stats.totalClients = Object.keys(clients).length;
    stats.lastClientAt = now;
    writeJsonFile(STATS_FILE, stats);
    syncStatsToFirestore(stats);
  }

  return clients[idStr];
}

/**
 * User Blocklist management
 */
export function banUser(chatId, reason = 'Blocked by admin') {
  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(chatId);
  const now = new Date().toISOString();

  if (!clients[idStr]) {
    clients[idStr] = {
      id: Number(chatId) || chatId,
      firstName: 'Unknown',
      lastName: '',
      username: '',
      isActive: true,
      firstSeen: now,
      lastSeen: now,
      videosReceived: 0,
      seenVideos: [],
      subscription: null,
      freeVideosUsed: 0
    };
  }

  clients[idStr].isBanned = true;
  clients[idStr].bannedAt = now;
  clients[idStr].banReason = reason;
  writeJsonFile(CLIENTS_FILE, clients);
  syncClientToFirestore(clients[idStr]);
  return clients[idStr];
}

export function unbanUser(chatId) {
  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(chatId);
  if (!clients[idStr]) return null;

  clients[idStr].isBanned = false;
  clients[idStr].bannedAt = null;
  clients[idStr].banReason = null;
  writeJsonFile(CLIENTS_FILE, clients);
  syncClientToFirestore(clients[idStr]);
  return clients[idStr];
}

export function isUserBanned(chatId) {
  const adminId = getAdminChatId();
  if (adminId && String(chatId) === adminId) return false;
  const client = getClient(chatId);
  return Boolean(client?.isBanned);
}

export function getBannedUsers() {
  return getClients(false).filter(c => Boolean(c.isBanned));
}

/**
 * Mark a client as inactive (e.g. if bot was blocked)
 */
export function deactivateClient(chatId, reason = 'bot_blocked') {
  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(chatId);
  if (clients[idStr]) {
    clients[idStr].isActive = false;
    clients[idStr].deactivatedReason = reason;
    clients[idStr].deactivatedAt = new Date().toISOString();
    writeJsonFile(CLIENTS_FILE, clients);
    syncClientToFirestore({
      id: clients[idStr].id,
      isActive: false,
      deactivatedReason: clients[idStr].deactivatedReason,
      deactivatedAt: clients[idStr].deactivatedAt
    });
  }
}

/**
 * Retrieve all registered clients
 */
export function getClients(activeOnly = false) {
  const clients = readJsonFile(CLIENTS_FILE, {});
  const list = Object.values(clients);
  if (activeOnly) {
    return list.filter(c => c.isActive !== false && !c.isBanned);
  }
  return list;
}

/**
 * Get client by ID
 */
export function getClient(chatId) {
  const clients = readJsonFile(CLIENTS_FILE, {});
  return clients[String(chatId)] || null;
}

/**
 * Lookup a client by numeric user ID OR @username (case-insensitive)
 */
export function findClientByIdentifier(identifier) {
  if (!identifier) return null;
  const raw = String(identifier).trim();
  const clients = readJsonFile(CLIENTS_FILE, {});

  // 1. Direct ID match
  if (clients[raw]) {
    return clients[raw];
  }

  // 2. Username match (with or without leading @)
  const cleanUser = raw.replace(/^@/, '').toLowerCase();
  if (!cleanUser) return null;

  for (const client of Object.values(clients)) {
    const clientUser = (client.username || '').replace(/^@/, '').toLowerCase();
    if (clientUser && clientUser === cleanUser) {
      return client;
    }
  }

  return null;
}

/**
 * Compute total Stars paid and purchase count for a specific client
 */
export function getClientPaymentSummary(chatId) {
  const payments = Object.values(readJsonFile(PAYMENTS_FILE, {}));
  const idStr = String(chatId);
  let totalStars = 0;
  let paidOrders = 0;
  let giftOrders = 0;

  for (const p of payments) {
    if (String(p.chatId) !== idStr) continue;
    const stars = Number(p.starsPaid) || 0;
    if (stars > 0) {
      totalStars += stars;
      paidOrders++;
    } else {
      giftOrders++;
    }
  }

  return { totalStars, paidOrders, giftOrders };
}

/**
 * Record a video sent event for a client
 */
export function recordVideoSent(chatId, videoId = null) {
  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(chatId);
  if (clients[idStr]) {
    clients[idStr].videosReceived = (clients[idStr].videosReceived || 0) + 1;
    clients[idStr].lastVideoAt = new Date().toISOString();
    if (videoId) {
      if (!Array.isArray(clients[idStr].seenVideos)) {
        clients[idStr].seenVideos = [];
      }
      if (!clients[idStr].seenVideos.includes(videoId)) {
        clients[idStr].seenVideos.push(videoId);
      }
    }
    writeJsonFile(CLIENTS_FILE, clients);
    syncClientToFirestore({
      id: clients[idStr].id,
      videosReceived: clients[idStr].videosReceived,
      lastVideoAt: clients[idStr].lastVideoAt,
      seenVideos: clients[idStr].seenVideos
    });
  }

  const stats = readJsonFile(STATS_FILE, { videosSent: 0, broadcastsSent: 0 });
  stats.videosSent = (stats.videosSent || 0) + 1;
  stats.totalClients = Object.keys(clients).length;
  stats.lastSentAt = new Date().toISOString();
  writeJsonFile(STATS_FILE, stats);
  syncStatsToFirestore(stats);
}

/**
 * Activate or extend a subscription for a client
 */
export function activateSubscription(chatId, { plan = '1_day', durationMs = 24 * 60 * 60 * 1000, starsPaid = 0, chargeId = '' } = {}) {
  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(chatId);
  const existing = clients[idStr];
  if (!existing) return null;

  const now = Date.now();
  let baseTime = now;

  // If already active, extend from previous expiration
  if (existing.subscription?.expiresAt) {
    const prevExpires = new Date(existing.subscription.expiresAt).getTime();
    if (prevExpires > now) {
      baseTime = prevExpires;
    }
  }

  const expiresAt = new Date(baseTime + durationMs).toISOString();
  const effectiveChargeId = chargeId || `pay_${idStr}_${now}`;

  existing.subscription = {
    isActive: true,
    plan,
    activatedAt: new Date(now).toISOString(),
    expiresAt,
    starsPaid,
    chargeId: effectiveChargeId
  };

  // Reset expiry reminder flags for the new/extended cycle
  existing.reminderState = {
    soonSentForExpiresAt: null,
    expiredSentForExpiresAt: null
  };

  writeJsonFile(CLIENTS_FILE, clients);
  syncClientToFirestore(existing);

  const paymentRecord = {
    chatId: idStr,
    firstName: existing.firstName || '',
    username: existing.username || '',
    plan,
    starsPaid: Number(starsPaid) || 0,
    chargeId: effectiveChargeId,
    paidAt: new Date(now).toISOString(),
    expiresAt
  };

  const payments = readJsonFile(PAYMENTS_FILE, {});
  payments[effectiveChargeId] = paymentRecord;
  writeJsonFile(PAYMENTS_FILE, payments);
  syncPaymentToFirestore(paymentRecord);

  return existing.subscription;
}

/**
 * Mark an expiry reminder ('soon' or 'expired') as sent for a subscription expiration timestamp
 */
export function markExpiryReminderSent(chatId, type, expiresAt) {
  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(chatId);
  if (!clients[idStr]) return;

  if (!clients[idStr].reminderState) {
    clients[idStr].reminderState = {};
  }
  if (type === 'soon') {
    clients[idStr].reminderState.soonSentForExpiresAt = expiresAt;
  } else if (type === 'expired') {
    clients[idStr].reminderState.expiredSentForExpiresAt = expiresAt;
  }

  writeJsonFile(CLIENTS_FILE, clients);
  syncClientToFirestore(clients[idStr]);
}

/**
 * Check subscription status of a client
 */
export function getSubscriptionStatus(chatId) {
  const adminId = getAdminChatId();
  if (adminId && String(chatId) === adminId) {
    return {
      isSubscribed: true,
      isAdmin: true,
      remainingHours: 9999,
      expiresAt: null
    };
  }

  const client = getClient(chatId);
  if (!client || !client.subscription?.expiresAt) {
    return {
      isSubscribed: false,
      remainingHours: 0,
      expiresAt: null
    };
  }

  const now = Date.now();
  const expires = new Date(client.subscription.expiresAt).getTime();

  if (expires > now) {
    const diffMs = expires - now;
    const remainingHours = Math.ceil(diffMs / (1000 * 60 * 60));
    return {
      isSubscribed: true,
      remainingHours,
      expiresAt: client.subscription.expiresAt,
      plan: client.subscription.plan
    };
  }

  return {
    isSubscribed: false,
    remainingHours: 0,
    expiresAt: client.subscription.expiresAt,
    isExpired: true
  };
}

/**
 * Async version of getSubscriptionStatus with live Firestore fallback for BOTH free & paid users
 */
export async function getSubscriptionStatusAsync(chatId) {
  const status = getSubscriptionStatus(chatId);
  if (status.isSubscribed) return status;

  if (isFirestoreEnabled()) {
    try {
      const db = getFirestoreDb();
      const doc = await db?.collection('clients').doc(String(chatId)).get();
      if (doc && doc.exists) {
        const data = doc.data();
        const clients = readJsonFile(CLIENTS_FILE, {});
        const local = clients[String(chatId)] || {};

        const freeTrial = mergeFreeTrialState(data, local);
        const adState = mergeAdRewardState(data, local);
        clients[String(chatId)] = {
          ...local,
          ...data,
          isBanned: data.isBanned !== undefined ? Boolean(data.isBanned) : Boolean(local.isBanned),
          freeTrialWindowStart: freeTrial.freeTrialWindowStart,
          freeTrialUpdatedAt: freeTrial.freeTrialUpdatedAt,
          freeVideosUsed: freeTrial.freeVideosUsed,
          bonusVideos: adState.bonusVideos,
          adRewardsToday: adState.adRewardsToday,
          adRewardWindowStart: adState.adRewardWindowStart,
          lastAdRewardAt: adState.lastAdRewardAt,
          totalAdRewardsEarned: adState.totalAdRewardsEarned,
          adRewardUpdatedAt: adState.adRewardUpdatedAt,
          subscription: pickBestSubscription(data.subscription, local.subscription),
          videosReceived: Math.max(data.videosReceived || 0, local.videosReceived || 0),
          seenVideos: Array.from(new Set([...(data.seenVideos || []), ...(local.seenVideos || [])]))
        };
        writeJsonFile(CLIENTS_FILE, clients);

        const sub = clients[String(chatId)].subscription;
        if (sub?.expiresAt) {
          const now = Date.now();
          const expires = new Date(sub.expiresAt).getTime();
          if (expires > now) {
            const diffMs = expires - now;
            const remainingHours = Math.ceil(diffMs / (1000 * 60 * 60));
            return {
              isSubscribed: true,
              remainingHours,
              expiresAt: sub.expiresAt,
              plan: sub.plan
            };
          }
        }
      }
    } catch (err) {
      console.error(`[FirestoreFallbackError] Failed to fetch client ${chatId}:`, err.message);
    }
  }

  return status;
}

/**
 * Get the configured IANA timezone for daily 12:00 AM resets (defaults to Asia/Kolkata / IST).
 */
export function getDailyResetTimezone() {
  return getValidTimezone(getBotSettings().dailyResetTimezone);
}

/**
 * Returns YYYY-MM-DD calendar date key in the specified IANA timezone.
 */
export function getDayKey(ms = Date.now(), timeZone = getDailyResetTimezone()) {
  const tz = getValidTimezone(timeZone);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(ms));
  const y = parts.find(p => p.type === 'year')?.value;
  const m = parts.find(p => p.type === 'month')?.value;
  const d = parts.find(p => p.type === 'day')?.value;
  return `${y}-${m}-${d}`;
}

/**
 * Returns exact UTC epoch ms of the next 12:00 AM (00:00:00.000) in `timeZone`.
 */
export function getNextMidnightMs(nowMs = Date.now(), timeZone = getDailyResetTimezone()) {
  const tz = getValidTimezone(timeZone);
  const currentDay = getDayKey(nowMs, tz);

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).formatToParts(new Date(nowMs));
  const h = Number(parts.find(p => p.type === 'hour')?.value || 0) % 24;
  const min = Number(parts.find(p => p.type === 'minute')?.value || 0);
  const sec = Number(parts.find(p => p.type === 'second')?.value || 0);
  const elapsedTodayMs = ((h * 3600) + (min * 60) + sec) * 1000 + (nowMs % 1000);
  let candidate = nowMs + (24 * 60 * 60 * 1000 - elapsedTodayMs);

  // Snap accurately across any DST transition within ±2h
  if (getDayKey(candidate, tz) === currentDay) {
    candidate += 2 * 60 * 60 * 1000;
  }
  while (getDayKey(candidate - 60000, tz) !== currentDay) {
    candidate -= 60000;
  }
  while (getDayKey(candidate - 1000, tz) !== currentDay) {
    candidate -= 1000;
  }
  return candidate - (candidate % 1000);
}

/**
 * Shared daily free-trial evaluation — resets automatically at 12:00 AM every day
 * in `dailyResetTimezone` (default: Asia/Kolkata / IST).
 */
function evaluateFreeTrialAccess(chatId, status, nowMs = Date.now()) {
  const freeLimit = getFreeVideosLimit();
  const tz = getDailyResetTimezone();
  const todayKey = getDayKey(nowMs, tz);
  const nextMidnightMs = getNextMidnightMs(nowMs, tz);
  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(chatId);
  const client = clients[idStr];
  const bonusBalance = Math.max(0, Number(client?.bonusVideos) || 0);

  if (freeLimit <= 0) {
    if (bonusBalance > 0) {
      return { allowed: true, reason: 'ad_bonus', remainingBonus: bonusBalance, status };
    }
    return {
      allowed: false,
      reason: 'subscription_required',
      remainingWaitMs: Math.max(0, nextMidnightMs - nowMs),
      resetAt: new Date(nextMidnightMs).toISOString(),
      adStatus: getAdRewardStatus(chatId, nowMs),
      status
    };
  }

  const used = client?.freeVideosUsed || 0;
  const windowStart = client?.freeTrialWindowStart || client?.lastVideoAt || client?.firstSeen;
  const startMs = windowStart ? new Date(windowStart).getTime() : 0;
  const isNewDay = Boolean(used > 0 && startMs > 0 && getDayKey(startMs, tz) !== todayKey);

  if (isNewDay) {
    // New calendar day (past 12:00 AM): refresh free limit atomically
    let syncPromise = null;
    if (client) {
      client.freeVideosUsed = 0;
      client.freeTrialWindowStart = null;
      client.freeTrialUpdatedAt = new Date(nowMs).toISOString();
      writeJsonFile(CLIENTS_FILE, clients);
      syncPromise = syncClientToFirestore({
        id: client.id,
        freeVideosUsed: 0,
        freeTrialWindowStart: null,
        freeTrialUpdatedAt: client.freeTrialUpdatedAt
      });
    }
    return { allowed: true, reason: 'free_trial', remainingFree: freeLimit, remainingBonus: bonusBalance, refreshed: true, syncPromise, status };
  }

  if (used < freeLimit) {
    return { allowed: true, reason: 'free_trial', remainingFree: freeLimit - used, remainingBonus: bonusBalance, status };
  }

  // Daily free videos exhausted — allow spending earned ad-reward bonus videos!
  if (bonusBalance > 0) {
    return {
      allowed: true,
      reason: 'ad_bonus',
      remainingBonus: bonusBalance,
      remainingWaitMs: Math.max(0, nextMidnightMs - nowMs),
      resetAt: new Date(nextMidnightMs).toISOString(),
      status
    };
  }

  return {
    allowed: false,
    reason: 'subscription_required',
    remainingWaitMs: Math.max(0, nextMidnightMs - nowMs),
    resetAt: new Date(nextMidnightMs).toISOString(),
    adStatus: getAdRewardStatus(chatId, nowMs),
    status
  };
}

/**
 * Compute current ad-reward eligibility, daily cap (resets 12:00 AM), cooldown, and bonus balance
 */
export function getAdRewardStatus(chatId, nowMs = Date.now()) {
  const settings = getBotSettings();
  const tz = getValidTimezone(settings.dailyResetTimezone);
  const client = getClient(chatId) || {};
  const bonusVideos = Math.max(0, Number(client.bonusVideos) || 0);
  const maxPerDay = Math.max(0, Number(settings.maxAdRewardsPerDay) || 0);
  const cooldownSec = Math.max(0, Number(settings.adCooldownSeconds) || 0);

  let usedToday = Math.max(0, Number(client.adRewardsToday) || 0);
  const winStart = client.adRewardWindowStart ? new Date(client.adRewardWindowStart).getTime() : 0;
  if (!winStart || getDayKey(winStart, tz) !== getDayKey(nowMs, tz)) {
    usedToday = 0;
  }

  const lastAt = client.lastAdRewardAt ? new Date(client.lastAdRewardAt).getTime() : 0;
  const cooldownRemainingMs = lastAt ? Math.max(0, (lastAt + cooldownSec * 1000) - nowMs) : 0;
  const remainingToday = Math.max(0, maxPerDay - usedToday);

  return {
    enabled: Boolean(settings.adsEnabled),
    provider: settings.adProvider || 'test',
    bonusVideosPerAd: settings.bonusVideosPerAd || 2,
    bonusVideos,
    usedToday,
    maxPerDay,
    remainingToday,
    cooldownRemainingSeconds: Math.ceil(cooldownRemainingMs / 1000),
    canWatch: Boolean(settings.adsEnabled) && remainingToday > 0 && cooldownRemainingMs === 0 && !client.isBanned,
    miniAppUrl: settings.miniAppUrl || 'https://tellman.onrender.com',
    resetAt: new Date(getNextMidnightMs(nowMs, tz)).toISOString()
  };
}

/**
 * Grant bonus videos after a verified rewarded ad completion
 */
export function grantAdRewardBonus(chatId, bonusCount = null, nowMs = Date.now()) {
  const settings = getBotSettings();
  const award = bonusCount !== null ? Math.max(1, Number(bonusCount)) : settings.bonusVideosPerAd;
  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(chatId);
  const nowIso = new Date(nowMs).toISOString();

  if (!clients[idStr]) {
    clients[idStr] = {
      id: Number(chatId) || chatId,
      firstName: '',
      lastName: '',
      username: '',
      isActive: true,
      firstSeen: nowIso,
      lastSeen: nowIso,
      videosReceived: 0,
      seenVideos: [],
      subscription: null,
      freeVideosUsed: 0
    };
  }

  const c = clients[idStr];
  const tz = getValidTimezone(settings.dailyResetTimezone);
  const prevWin = c.adRewardWindowStart ? new Date(c.adRewardWindowStart).getTime() : 0;
  if (!prevWin || getDayKey(prevWin, tz) !== getDayKey(nowMs, tz)) {
    c.adRewardWindowStart = nowIso;
    c.adRewardsToday = 0;
  }

  c.adRewardsToday = (Number(c.adRewardsToday) || 0) + 1;
  c.bonusVideos = (Number(c.bonusVideos) || 0) + award;
  c.totalAdRewardsEarned = (Number(c.totalAdRewardsEarned) || 0) + 1;
  c.lastAdRewardAt = nowIso;
  c.adRewardUpdatedAt = nowIso;
  writeJsonFile(CLIENTS_FILE, clients);

  const syncPromise = syncClientToFirestore({
    id: c.id,
    bonusVideos: c.bonusVideos,
    adRewardsToday: c.adRewardsToday,
    adRewardWindowStart: c.adRewardWindowStart,
    lastAdRewardAt: c.lastAdRewardAt,
    totalAdRewardsEarned: c.totalAdRewardsEarned,
    adRewardUpdatedAt: c.adRewardUpdatedAt
  });

  const stats = readJsonFile(STATS_FILE, { videosSent: 0, broadcastsSent: 0 });
  stats.totalAdRewards = (stats.totalAdRewards || 0) + 1;
  writeJsonFile(STATS_FILE, stats);
  syncStatsToFirestore(stats);

  return {
    awarded: award,
    bonusVideos: c.bonusVideos,
    adRewardsToday: c.adRewardsToday,
    remainingToday: Math.max(0, settings.maxAdRewardsPerDay - c.adRewardsToday),
    syncPromise
  };
}

/**
 * Consume 1 ad-earned bonus video after successful delivery
 */
export function consumeBonusVideo(chatId, nowMs = Date.now()) {
  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(chatId);
  if (!clients[idStr]) return Promise.resolve(false);

  const current = Math.max(0, Number(clients[idStr].bonusVideos) || 0);
  if (current <= 0) return Promise.resolve(false);

  clients[idStr].bonusVideos = current - 1;
  clients[idStr].adRewardUpdatedAt = new Date(nowMs).toISOString();
  writeJsonFile(CLIENTS_FILE, clients);

  return syncClientToFirestore({
    id: clients[idStr].id,
    bonusVideos: clients[idStr].bonusVideos,
    adRewardUpdatedAt: clients[idStr].adRewardUpdatedAt
  });
}

/**
 * Async version of canUserAccessVideo with live Firestore fallback
 */
export async function canUserAccessVideoAsync(chatId, nowMs = Date.now()) {
  if (isUserBanned(chatId)) {
    return { allowed: false, reason: 'banned', status: { isSubscribed: false } };
  }

  const status = await getSubscriptionStatusAsync(chatId);
  if (status.isSubscribed) {
    return { allowed: true, reason: 'subscribed', status };
  }

  const result = evaluateFreeTrialAccess(chatId, status, nowMs);
  if (result.syncPromise) {
    await result.syncPromise;
    delete result.syncPromise;
  }
  return result;
}

/**
 * Determine if user can watch video (subscription or free trial with 12:00 AM reset)
 */
export function canUserAccessVideo(chatId, nowMs = Date.now()) {
  if (isUserBanned(chatId)) {
    return { allowed: false, reason: 'banned', status: { isSubscribed: false } };
  }

  const status = getSubscriptionStatus(chatId);
  if (status.isSubscribed) {
    return { allowed: true, reason: 'subscribed', status };
  }

  const result = evaluateFreeTrialAccess(chatId, status, nowMs);
  delete result.syncPromise;
  return result;
}

/**
 * Compute how many videos a user is allowed to receive right now (used by /collection).
 * - VIP / Admin: unlimited (`Infinity`).
 * - Free user: remaining daily free limit + earned ad-bonus videos.
 */
function buildAllowanceResult(chatId, status, access, nowMs = Date.now()) {
  if (access.reason === 'banned') {
    return {
      allowed: false,
      reason: 'banned',
      isSubscribed: false,
      isUnlimited: false,
      remainingFree: 0,
      remainingBonus: 0,
      totalAvailable: 0,
      remainingWaitMs: 0,
      adStatus: null,
      status
    };
  }
  if (status.isSubscribed) {
    return {
      allowed: true,
      reason: 'subscribed',
      isSubscribed: true,
      isUnlimited: true,
      remainingFree: Infinity,
      remainingBonus: Infinity,
      totalAvailable: Infinity,
      remainingWaitMs: 0,
      adStatus: null,
      status
    };
  }
  const client = getClient(chatId) || {};
  const remainingFree = access.allowed && access.reason === 'free_trial'
    ? Math.max(0, Number(access.remainingFree) || 0)
    : 0;
  const remainingBonus = Math.max(0, Number(client.bonusVideos) || 0);
  const totalAvailable = remainingFree + remainingBonus;
  const tz = getDailyResetTimezone();
  const nextMidnightMs = getNextMidnightMs(nowMs, tz);

  return {
    allowed: totalAvailable > 0,
    reason: access.reason,
    isSubscribed: false,
    isUnlimited: false,
    remainingFree,
    remainingBonus,
    totalAvailable,
    remainingWaitMs: access.remainingWaitMs !== undefined ? access.remainingWaitMs : Math.max(0, nextMidnightMs - nowMs),
    resetAt: access.resetAt || new Date(nextMidnightMs).toISOString(),
    adStatus: getAdRewardStatus(chatId, nowMs),
    status
  };
}

export function getUserVideoAllowance(chatId, nowMs = Date.now()) {
  const access = canUserAccessVideo(chatId, nowMs);
  return buildAllowanceResult(chatId, access.status || { isSubscribed: false }, access, nowMs);
}

export async function getUserVideoAllowanceAsync(chatId, nowMs = Date.now()) {
  const access = await canUserAccessVideoAsync(chatId, nowMs);
  return buildAllowanceResult(chatId, access.status || { isSubscribed: false }, access, nowMs);
}

/**
 * Atomically consume `count` delivered videos from a free user's allowance:
 * consumes daily free quota first, then ad-reward bonus videos.
 */
export function consumeUserVideoAllowance(chatId, count, nowMs = Date.now()) {
  const toConsume = Math.max(0, Math.floor(Number(count) || 0));
  if (toConsume <= 0) {
    return Promise.resolve({ freeConsumed: 0, bonusConsumed: 0 });
  }

  const sub = getSubscriptionStatus(chatId);
  if (sub.isSubscribed || sub.isAdmin) {
    return Promise.resolve({ freeConsumed: 0, bonusConsumed: 0 });
  }

  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(chatId);
  const client = clients[idStr];
  if (!client) {
    return Promise.resolve({ freeConsumed: 0, bonusConsumed: 0 });
  }

  const tz = getDailyResetTimezone();
  const todayKey = getDayKey(nowMs, tz);
  const nowIso = new Date(nowMs).toISOString();
  const freeLimit = getFreeVideosLimit();

  const prevStartMs = client.freeTrialWindowStart ? new Date(client.freeTrialWindowStart).getTime() : 0;
  if (!prevStartMs || getDayKey(prevStartMs, tz) !== todayKey) {
    client.freeTrialWindowStart = nowIso;
    client.freeVideosUsed = 0;
  }

  const freeUsed = Math.max(0, Number(client.freeVideosUsed) || 0);
  const freeLeft = Math.max(0, freeLimit - freeUsed);
  const freeConsumed = Math.min(freeLeft, toConsume);
  const remainingAfterFree = toConsume - freeConsumed;

  const bonusLeft = Math.max(0, Number(client.bonusVideos) || 0);
  const bonusConsumed = Math.min(bonusLeft, remainingAfterFree);

  const patch = { id: client.id };
  if (freeConsumed > 0) {
    client.freeVideosUsed = freeUsed + freeConsumed;
    client.freeTrialUpdatedAt = nowIso;
    patch.freeVideosUsed = client.freeVideosUsed;
    patch.freeTrialWindowStart = client.freeTrialWindowStart;
    patch.freeTrialUpdatedAt = nowIso;
  }
  if (bonusConsumed > 0) {
    client.bonusVideos = bonusLeft - bonusConsumed;
    client.adRewardUpdatedAt = nowIso;
    patch.bonusVideos = client.bonusVideos;
    patch.adRewardUpdatedAt = nowIso;
  }

  if (freeConsumed > 0 || bonusConsumed > 0) {
    writeJsonFile(CLIENTS_FILE, clients);
    return syncClientToFirestore(patch).then(() => ({ freeConsumed, bonusConsumed }));
  }

  return Promise.resolve({ freeConsumed: 0, bonusConsumed: 0 });
}

/**
 * Determine whether content protection (prevent saving/forwarding) applies to this recipient.
 * Premium (subscribed) users and admins can ALWAYS save videos (protect_content = false).
 */
export function shouldProtectContentForUser(chatId) {
  const settings = getBotSettings();
  if (!settings.protectFreeVideos) return false;
  const sub = getSubscriptionStatus(chatId);
  if (sub.isSubscribed || sub.isAdmin) return false;
  return true;
}

/**
 * Record usage of free trial video
 */
export function incrementFreeVideoUsed(chatId, nowMs = Date.now()) {
  const clients = readJsonFile(CLIENTS_FILE, {});
  const idStr = String(chatId);
  if (clients[idStr]) {
    const tz = getDailyResetTimezone();
    const prevStart = clients[idStr].freeTrialWindowStart;
    const prevStartMs = prevStart ? new Date(prevStart).getTime() : 0;
    const isNewDay = !prevStartMs || getDayKey(prevStartMs, tz) !== getDayKey(nowMs, tz);
    if (isNewDay) {
      clients[idStr].freeTrialWindowStart = new Date(nowMs).toISOString();
      clients[idStr].freeVideosUsed = 0;
    }
    clients[idStr].freeVideosUsed = (clients[idStr].freeVideosUsed || 0) + 1;
    clients[idStr].freeTrialUpdatedAt = new Date(nowMs).toISOString();
    writeJsonFile(CLIENTS_FILE, clients);
    return syncClientToFirestore({
      id: clients[idStr].id,
      freeVideosUsed: clients[idStr].freeVideosUsed,
      freeTrialWindowStart: clients[idStr].freeTrialWindowStart,
      freeTrialUpdatedAt: clients[idStr].freeTrialUpdatedAt
    });
  }
  return Promise.resolve(false);
}

/**
 * Get seen videos for a specific client
 */
export function getClientSeenVideos(chatId) {
  const client = getClient(chatId);
  return client?.seenVideos || [];
}

/**
 * Record broadcast stats
 */
export function recordBroadcast(recipientCount) {
  const stats = readJsonFile(STATS_FILE, { videosSent: 0, broadcastsSent: 0 });
  stats.broadcastsSent = (stats.broadcastsSent || 0) + 1;
  stats.lastBroadcastAt = new Date().toISOString();
  stats.lastBroadcastRecipients = recipientCount;
  writeJsonFile(STATS_FILE, stats);
  syncStatsToFirestore(stats);
}

/**
 * Revenue & Payment Analytics computed from payments + clients records
 */
export function getRevenueAnalytics() {
  const payments = Object.values(readJsonFile(PAYMENTS_FILE, {}));
  const clients = getClients(false);
  const now = Date.now();
  const oneDayAgo = now - 24 * 60 * 60 * 1000;
  const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
  const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;

  let totalStars = 0;
  let todayStars = 0;
  let weekStars = 0;
  let monthStars = 0;
  let paidTransactions = 0;
  let giftTransactions = 0;
  const buyerMap = new Map();

  for (const p of payments) {
    const stars = Number(p.starsPaid) || 0;
    const ts = p.paidAt ? new Date(p.paidAt).getTime() : 0;

    totalStars += stars;
    if (stars > 0) {
      paidTransactions++;
      if (ts >= oneDayAgo) todayStars += stars;
      if (ts >= sevenDaysAgo) weekStars += stars;
      if (ts >= thirtyDaysAgo) monthStars += stars;

      const prev = buyerMap.get(String(p.chatId)) || {
        chatId: String(p.chatId),
        firstName: p.firstName || '',
        username: p.username || '',
        totalStars: 0,
        purchases: 0
      };
      prev.totalStars += stars;
      prev.purchases += 1;
      buyerMap.set(String(p.chatId), prev);
    } else {
      giftTransactions++;
    }
  }

  const activeVipCount = clients.filter(
    c => c.subscription?.expiresAt && new Date(c.subscription.expiresAt).getTime() > now
  ).length;
  const paidBuyersCount = buyerMap.size;
  const totalClients = clients.length;
  const conversionRate = totalClients > 0
    ? Number(((paidBuyersCount / totalClients) * 100).toFixed(1))
    : 0;

  const topBuyers = Array.from(buyerMap.values())
    .sort((a, b) => b.totalStars - a.totalStars)
    .slice(0, 5);

  const recentPayments = [...payments]
    .sort((a, b) => (new Date(b.paidAt || 0).getTime()) - (new Date(a.paidAt || 0).getTime()))
    .slice(0, 10);

  return {
    totalStars,
    todayStars,
    weekStars,
    monthStars,
    totalTransactions: payments.length,
    paidTransactions,
    giftTransactions,
    paidBuyersCount,
    activeVipCount,
    totalClients,
    conversionRate,
    topBuyers,
    recentPayments
  };
}

/**
 * Get overall bot statistics
 */
export function getStats() {
  const clients = getClients(false);
  const activeClients = clients.filter(c => c.isActive !== false && !c.isBanned);
  const bannedClients = clients.filter(c => Boolean(c.isBanned));
  const now = Date.now();
  const subscribedClients = clients.filter(c => {
    if (c.isBanned) return false;
    if (!c.subscription?.expiresAt) return false;
    return new Date(c.subscription.expiresAt).getTime() > now;
  });
  const stats = readJsonFile(STATS_FILE, { videosSent: 0, broadcastsSent: 0 });

  return {
    totalClients: clients.length,
    activeClients: activeClients.length,
    subscribedClients: subscribedClients.length,
    bannedClients: bannedClients.length,
    inactiveClients: clients.length - activeClients.length,
    totalVideosSent: stats.videosSent || 0,
    broadcastsCount: stats.broadcastsSent || 0,
    totalAdRewards: stats.totalAdRewards || 0,
    lastSentAt: stats.lastSentAt || null,
    isFirestoreActive: isFirestoreEnabled()
  };
}
