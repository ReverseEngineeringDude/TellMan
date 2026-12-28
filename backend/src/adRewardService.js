import crypto from 'crypto';
import {
  getBotSettings,
  getAdRewardStatus,
  grantAdRewardBonus,
  isUserBanned
} from './storage.js';

const SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const FUTURE_SKEW_SECONDS = 300; // Allow 5 minutes clock drift

// In-memory store of short-lived one-time ad sessions
// sessionId -> { sessionId, userId, provider, blockId, createdAt, minDurationMs, expiresAt, used }
const adSessions = new Map();

function pruneExpiredSessions(nowMs = Date.now()) {
  for (const [id, session] of adSessions.entries()) {
    if (nowMs > session.expiresAt) {
      adSessions.delete(id);
    }
  }
}

export function clearAdSessions() {
  adSessions.clear();
}

/**
 * Cryptographically verify Telegram Mini App initData using HMAC-SHA256.
 * Spec: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function verifyTelegramInitData(initData, botToken, maxAgeSeconds = 86400, nowMs = Date.now()) {
  if (!initData || typeof initData !== 'string') {
    return { valid: false, error: 'Missing Telegram initData.' };
  }
  if (!botToken || typeof botToken !== 'string') {
    return { valid: false, error: 'Server bot token is not configured.' };
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) {
    return { valid: false, error: 'Missing or invalid initData signature.' };
  }

  // Sort all parameters except `hash` alphabetically and join with '\n'
  const pairs = [];
  for (const [key, value] of params.entries()) {
    if (key === 'hash') continue;
    pairs.push(`${key}=${value}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(botToken)
    .digest();

  const computedHashHex = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  const providedBuf = Buffer.from(hash, 'hex');
  const computedBuf = Buffer.from(computedHashHex, 'hex');

  if (providedBuf.length !== computedBuf.length || !crypto.timingSafeEqual(providedBuf, computedBuf)) {
    return { valid: false, error: 'Invalid Telegram initData signature.' };
  }

  const authDateRaw = params.get('auth_date');
  const authDate = parseInt(authDateRaw || '', 10);
  if (Number.isNaN(authDate) || authDate <= 0) {
    return { valid: false, error: 'Missing or invalid auth_date.' };
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (authDate > nowSec + FUTURE_SKEW_SECONDS) {
    return { valid: false, error: 'initData auth_date is in the future.' };
  }
  if (maxAgeSeconds > 0 && (nowSec - authDate) > maxAgeSeconds) {
    return { valid: false, error: 'Telegram session expired. Please reopen the Mini App from the bot.' };
  }

  const userRaw = params.get('user');
  if (!userRaw) {
    return { valid: false, error: 'Missing user payload in initData.' };
  }

  let user;
  try {
    user = JSON.parse(userRaw);
  } catch {
    return { valid: false, error: 'Malformed user payload in initData.' };
  }

  if (!user || !user.id) {
    return { valid: false, error: 'Invalid user ID in initData.' };
  }

  return {
    valid: true,
    user,
    authDate,
    queryId: params.get('query_id') || null
  };
}

/**
 * Create a one-time rewarded ad session nonce for a verified user.
 */
export function createAdSession(userId, nowMs = Date.now()) {
  pruneExpiredSessions(nowMs);

  if (!userId) {
    return { ok: false, error: 'Missing user ID.', code: 'missing_user' };
  }

  if (isUserBanned(userId)) {
    return { ok: false, error: 'Your account has been restricted by the administrator.', code: 'banned' };
  }

  const settings = getBotSettings();
  const status = getAdRewardStatus(userId, nowMs);

  if (!status.enabled) {
    return {
      ok: false,
      error: 'Rewarded ads are currently paused. Please try again later or upgrade to Premium.',
      code: 'ads_disabled',
      status
    };
  }

  if (status.remainingToday <= 0) {
    return {
      ok: false,
      error: `Daily ad reward limit reached (${status.maxPerDay}/${status.maxPerDay}). Come back after 12:00 AM or upgrade to Premium.`,
      code: 'daily_limit_reached',
      status
    };
  }

  if (status.cooldownRemainingSeconds > 0) {
    return {
      ok: false,
      error: `Please wait ${status.cooldownRemainingSeconds}s before watching another ad.`,
      code: 'cooldown_active',
      status
    };
  }

  const provider = settings.adProvider || 'test';
  const blockId = String(settings.adBlockId || '').trim();

  if ((provider === 'adsgram' || provider === 'monetag') && !blockId) {
    return {
      ok: false,
      error: `Ad provider "${provider}" is selected, but adBlockId is not configured yet.`,
      code: 'missing_block_id',
      status
    };
  }

  const durationSeconds = settings.adTestDurationSeconds || 5;
  const sessionId = crypto.randomBytes(16).toString('hex');
  const session = {
    sessionId,
    userId: String(userId),
    provider,
    blockId,
    createdAt: nowMs,
    minDurationMs: provider === 'test' ? durationSeconds * 1000 : 1000,
    expiresAt: nowMs + SESSION_TTL_MS,
    used: false
  };

  adSessions.set(sessionId, session);

  return {
    ok: true,
    sessionId,
    provider,
    blockId,
    durationSeconds,
    bonusVideosPerAd: settings.bonusVideosPerAd || 2,
    expiresAt: new Date(session.expiresAt).toISOString(),
    status
  };
}

/**
 * Validate and consume a one-time ad session, then grant bonus videos.
 */
export function completeAdSession(userId, sessionId, nowMs = Date.now()) {
  pruneExpiredSessions(nowMs);

  if (!userId || !sessionId || typeof sessionId !== 'string') {
    return { ok: false, error: 'Missing session ID or user ID.', code: 'invalid_request' };
  }

  if (isUserBanned(userId)) {
    return { ok: false, error: 'Your account has been restricted by the administrator.', code: 'banned' };
  }

  const session = adSessions.get(sessionId);
  if (!session) {
    return { ok: false, error: 'Ad session expired or not found. Please start a new ad.', code: 'session_not_found' };
  }

  if (String(session.userId) !== String(userId)) {
    return { ok: false, error: 'Ad session does not belong to this user.', code: 'session_mismatch' };
  }

  if (session.used) {
    return { ok: false, error: 'This ad reward has already been claimed.', code: 'already_claimed' };
  }

  if (nowMs > session.expiresAt) {
    adSessions.delete(sessionId);
    return { ok: false, error: 'Ad session expired. Please try again.', code: 'session_expired' };
  }

  const elapsedMs = nowMs - session.createdAt;
  if (elapsedMs < session.minDurationMs) {
    const remainingSec = Math.ceil((session.minDurationMs - elapsedMs) / 1000);
    return {
      ok: false,
      error: `Please finish watching the ad (${remainingSec}s remaining) before claiming your reward.`,
      code: 'too_early',
      remainingSeconds: remainingSec
    };
  }

  // Re-check live settings, daily cap, and cooldown right before granting reward
  const currentStatus = getAdRewardStatus(userId, nowMs);
  if (!currentStatus.enabled) {
    return { ok: false, error: 'Rewarded ads were paused.', code: 'ads_disabled', status: currentStatus };
  }
  if (currentStatus.remainingToday <= 0) {
    return { ok: false, error: 'Daily ad reward limit already reached.', code: 'daily_limit_reached', status: currentStatus };
  }
  if (currentStatus.cooldownRemainingSeconds > 0) {
    return {
      ok: false,
      error: `Please wait ${currentStatus.cooldownRemainingSeconds}s before claiming another reward.`,
      code: 'cooldown_active',
      status: currentStatus
    };
  }

  // Mark consumed before granting to prevent any double-claim race
  session.used = true;

  const grant = grantAdRewardBonus(userId, null, nowMs);
  const updatedStatus = getAdRewardStatus(userId, nowMs);

  return {
    ok: true,
    awarded: grant.awarded,
    bonusVideos: grant.bonusVideos,
    adRewardsToday: grant.adRewardsToday,
    remainingToday: grant.remainingToday,
    syncPromise: grant.syncPromise,
    status: updatedStatus
  };
}
