import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getFirestoreDb, isFirestoreEnabled } from './firebase.js';
import {
  recordVideoSent,
  shouldProtectContentForUser,
  deactivateClient
} from './storage.js';
import { buildVideoCaptionForUser } from './channelManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.join(__dirname, '../data');
const COLLECTIONS_FILE = path.join(DATA_DIR, 'collections.json');
const MEDIA_GROUP_MAX = 10;

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
if (!fs.existsSync(COLLECTIONS_FILE)) {
  fs.writeFileSync(COLLECTIONS_FILE, JSON.stringify({}, null, 2));
}

function readCollections() {
  try {
    if (!fs.existsSync(COLLECTIONS_FILE)) return {};
    return JSON.parse(fs.readFileSync(COLLECTIONS_FILE, 'utf-8'));
  } catch (err) {
    console.error('[Collections] Error reading collections.json:', err.message);
    return {};
  }
}

function writeCollections(data) {
  try {
    fs.writeFileSync(COLLECTIONS_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch (err) {
    console.error('[Collections] Error writing collections.json:', err.message);
  }
}

function syncCollectionToFirestore(collection) {
  if (!isFirestoreEnabled() || !collection?.code) return Promise.resolve(false);
  const db = getFirestoreDb();
  if (!db) return Promise.resolve(false);

  return db
    .collection('collections')
    .doc(String(collection.code))
    .set(collection, { merge: true })
    .then(() => true)
    .catch(err => {
      console.error(`[FirestoreSyncError] Failed to sync collection ${collection.code}:`, err.message);
      return false;
    });
}

function deleteCollectionFromFirestore(code) {
  if (!isFirestoreEnabled() || !code) return Promise.resolve(false);
  const db = getFirestoreDb();
  if (!db) return Promise.resolve(false);

  return db
    .collection('collections')
    .doc(String(code))
    .delete()
    .then(() => true)
    .catch(err => {
      console.error(`[FirestoreSyncError] Failed to delete collection ${code}:`, err.message);
      return false;
    });
}

/**
 * Normalize secret code (trimmed uppercase, only A-Z, 0-9, -, _).
 */
export function normalizeCollectionCode(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.trim().toUpperCase();
}

export function isValidCollectionCode(code) {
  return /^[A-Z0-9_-]{3,32}$/.test(code);
}

export function generateSecretCode(length = 8) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

/**
 * Restore all secret video collections from Cloud Firestore on startup.
 */
export async function loadCollectionsFromFirestore() {
  if (!isFirestoreEnabled()) return;
  const db = getFirestoreDb();
  if (!db) return;

  try {
    const snapshot = await db.collection('collections').get();
    const local = readCollections();
    const remoteCodes = new Set();

    snapshot.forEach(doc => {
      const code = normalizeCollectionCode(doc.id);
      if (!code) return;
      remoteCodes.add(code);
      const remote = doc.data();
      const existing = local[code];
      const remoteUpdated = remote.updatedAt ? new Date(remote.updatedAt).getTime() : 0;
      const localUpdated = existing?.updatedAt ? new Date(existing.updatedAt).getTime() : 0;

      if (!existing || remoteUpdated >= localUpdated) {
        local[code] = {
          ...remote,
          code,
          videos: Array.isArray(remote.videos) ? remote.videos : []
        };
      }
    });

    writeCollections(local);

    const missingRemote = Object.entries(local).filter(([code]) => !remoteCodes.has(code));
    if (missingRemote.length > 0) {
      await Promise.all(missingRemote.map(([, col]) => syncCollectionToFirestore(col)));
    }
    console.log(`✅ [Firestore] Synced ${snapshot.size} secret collection(s) from Cloud Firestore.`);
  } catch (err) {
    console.error('⚠️ [Firestore] Error syncing collections on boot:', err.message);
  }
}

export function createCollection({
  code = '',
  title = '',
  description = '',
  accessMode = 'all',
  expiresAt = null,
  maxClaims = null,
  createdBy = null,
  videos = []
} = {}) {
  const normalizedCode = code ? normalizeCollectionCode(code) : generateSecretCode(8);
  if (!isValidCollectionCode(normalizedCode)) {
    return { ok: false, error: 'Code must be 3–32 characters using only letters, numbers, "-" or "_".' };
  }

  const all = readCollections();
  if (all[normalizedCode]) {
    return { ok: false, error: `Collection code "${normalizedCode}" already exists.` };
  }

  const validAccess = ['all', 'vip'].includes(String(accessMode || 'all').toLowerCase())
    ? String(accessMode || 'all').toLowerCase()
    : 'all';
  const nowIso = new Date().toISOString();

  const dedupedVideos = [];
  const seenKeys = new Set();
  for (const v of videos) {
    const key = v.fileUniqueId || v.fileId;
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    dedupedVideos.push({
      id: v.id || `cv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      fileId: v.fileId,
      fileUniqueId: v.fileUniqueId || null,
      caption: v.caption || '',
      duration: v.duration || 0,
      width: v.width || null,
      height: v.height || null,
      addedAt: v.addedAt || nowIso
    });
  }

  const collection = {
    code: normalizedCode,
    title: String(title || `Collection ${normalizedCode}`).trim().slice(0, 80),
    description: String(description || '').trim().slice(0, 300),
    videos: dedupedVideos,
    isActive: true,
    accessMode: validAccess,
    expiresAt: expiresAt || null,
    maxClaims: maxClaims !== null && maxClaims !== undefined ? Math.max(1, Number(maxClaims)) : null,
    claimsCount: 0,
    createdBy: createdBy ? String(createdBy) : null,
    createdAt: nowIso,
    updatedAt: nowIso
  };

  all[normalizedCode] = collection;
  writeCollections(all);
  const syncPromise = syncCollectionToFirestore(collection);
  return { ok: true, collection, syncPromise };
}

export function getCollectionByCode(rawCode) {
  const code = normalizeCollectionCode(rawCode);
  if (!code) return null;
  const all = readCollections();
  return all[code] || null;
}

export function listCollections() {
  const all = readCollections();
  return Object.values(all).sort((a, b) => {
    const tA = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const tB = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    return tB - tA;
  });
}

export function getCollectionCount() {
  return Object.keys(readCollections()).length;
}

export function addVideoToCollection(rawCode, videoItem) {
  const code = normalizeCollectionCode(rawCode);
  const all = readCollections();
  const col = all[code];
  if (!col) return { ok: false, error: 'Collection not found.' };
  if (!videoItem?.fileId) return { ok: false, error: 'Missing video fileId.' };

  const videos = Array.isArray(col.videos) ? col.videos : [];
  const isDup = videos.some(v =>
    (videoItem.fileUniqueId && v.fileUniqueId && v.fileUniqueId === videoItem.fileUniqueId) ||
    (v.fileId === videoItem.fileId) ||
    (videoItem.sourceUrl && v.sourceUrl && v.sourceUrl === videoItem.sourceUrl)
  );
  if (isDup) {
    return { ok: true, added: false, reason: 'duplicate', total: videos.length, collection: col };
  }

  const nowIso = new Date().toISOString();
  const entry = {
    id: videoItem.id || `cv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    fileId: videoItem.fileId,
    fileUniqueId: videoItem.fileUniqueId || null,
    channelId: videoItem.channelId || null,
    messageId: videoItem.messageId || null,
    sourceUrl: videoItem.sourceUrl || null,
    caption: videoItem.caption || '',
    duration: videoItem.duration || 0,
    width: videoItem.width || null,
    height: videoItem.height || null,
    addedAt: nowIso
  };
  videos.push(entry);
  col.videos = videos;
  col.updatedAt = nowIso;
  all[code] = col;
  writeCollections(all);
  const syncPromise = syncCollectionToFirestore(col);
  return { ok: true, added: true, video: entry, total: videos.length, collection: col, syncPromise };
}

export function removeVideoFromCollection(rawCode, videoId) {
  const code = normalizeCollectionCode(rawCode);
  const all = readCollections();
  const col = all[code];
  if (!col) return { ok: false, error: 'Collection not found.' };

  const before = (col.videos || []).length;
  col.videos = (col.videos || []).filter(v => v.id !== videoId && v.fileId !== videoId);
  col.updatedAt = new Date().toISOString();
  all[code] = col;
  writeCollections(all);
  const syncPromise = syncCollectionToFirestore(col);
  return { ok: true, removed: col.videos.length < before, total: col.videos.length, collection: col, syncPromise };
}

export function setCollectionActive(rawCode, isActive) {
  const code = normalizeCollectionCode(rawCode);
  const all = readCollections();
  const col = all[code];
  if (!col) return null;

  col.isActive = Boolean(isActive);
  col.updatedAt = new Date().toISOString();
  all[code] = col;
  writeCollections(all);
  syncCollectionToFirestore(col);
  return col;
}

export function setCollectionAccessMode(rawCode, accessMode) {
  const code = normalizeCollectionCode(rawCode);
  const all = readCollections();
  const col = all[code];
  if (!col) return null;
  if (!['all', 'vip'].includes(String(accessMode).toLowerCase())) return null;

  col.accessMode = String(accessMode).toLowerCase();
  col.updatedAt = new Date().toISOString();
  all[code] = col;
  writeCollections(all);
  syncCollectionToFirestore(col);
  return col;
}

export function deleteCollection(rawCode) {
  const code = normalizeCollectionCode(rawCode);
  const all = readCollections();
  if (!all[code]) return false;

  delete all[code];
  writeCollections(all);
  deleteCollectionFromFirestore(code);
  return true;
}

export function recordCollectionClaim(rawCode) {
  const code = normalizeCollectionCode(rawCode);
  const all = readCollections();
  const col = all[code];
  if (!col) return null;

  col.claimsCount = (Number(col.claimsCount) || 0) + 1;
  col.lastClaimedAt = new Date().toISOString();
  col.updatedAt = col.lastClaimedAt;
  all[code] = col;
  writeCollections(all);
  syncCollectionToFirestore(col);
  return col;
}

/**
 * Validate whether a secret code exists, is active, not expired, and under maxClaims.
 */
export function validateCollectionAccess(rawCode, nowMs = Date.now()) {
  const col = getCollectionByCode(rawCode);
  if (!col || !col.isActive) {
    return { ok: false, reason: 'invalid_code', error: 'Invalid or inactive collection code.' };
  }
  if (!Array.isArray(col.videos) || col.videos.length === 0) {
    return { ok: false, reason: 'empty', error: 'This collection has no videos yet.' };
  }
  if (col.expiresAt && nowMs > new Date(col.expiresAt).getTime()) {
    return { ok: false, reason: 'expired', error: 'This collection code has expired.' };
  }
  if (col.maxClaims !== null && col.maxClaims !== undefined && (Number(col.claimsCount) || 0) >= col.maxClaims) {
    return { ok: false, reason: 'max_claims', error: 'This collection code has reached its maximum claims limit.' };
  }
  return { ok: true, collection: col };
}

function getRetryAfterMs(err) {
  const retryAfterSec = err?.response?.parameters?.retry_after;
  if (typeof retryAfterSec === 'number' && retryAfterSec > 0) {
    return (retryAfterSec + 1) * 1000;
  }
  return 0;
}

function isBlockedError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return err?.response?.error_code === 403 || msg.includes('bot was blocked') || msg.includes('user is deactivated');
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Deliver a collection (or a capped prefix of it for free users) in safe media-group batches of 10,
 * with automatic per-video fallback if a batch fails.
 */
export async function sendCollectionToUser(bot, chatId, collection, options = {}) {
  const allVideos = (collection?.videos || []).filter(v => Boolean(v.fileId));
  const totalInCollection = allVideos.length;
  const maxVideos = options.maxVideos !== undefined && options.maxVideos !== null && Number.isFinite(options.maxVideos)
    ? Math.max(0, Math.floor(options.maxVideos))
    : totalInCollection;

  const targetVideos = allVideos.slice(0, maxVideos);
  if (targetVideos.length === 0) {
    return {
      totalInCollection,
      attempted: 0,
      sent: 0,
      failed: 0,
      lockedRemaining: totalInCollection,
      blocked: false
    };
  }

  const protectContent = options.protectContent !== undefined
    ? Boolean(options.protectContent)
    : shouldProtectContentForUser(chatId);
  const batchDelayMs = options.batchDelayMs !== undefined ? options.batchDelayMs : 1200;
  const singleDelayMs = options.singleDelayMs !== undefined ? options.singleDelayMs : 350;

  let sent = 0;
  let failed = 0;
  let blocked = false;

  await bot.telegram.sendChatAction(chatId, 'upload_video').catch(() => {});

  // Split into Telegram media group chunks (max 10 per album)
  for (let i = 0; i < targetVideos.length && !blocked; i += MEDIA_GROUP_MAX) {
    const chunk = targetVideos.slice(i, i + MEDIA_GROUP_MAX);

    if (chunk.length === 1) {
      const vid = chunk[0];
      const caption = buildVideoCaptionForUser(chatId, vid.caption || '');
      try {
        await bot.telegram.sendVideo(chatId, vid.fileId, {
          caption,
          parse_mode: 'HTML',
          protect_content: protectContent,
          supports_streaming: true
        });
        recordVideoSent(chatId, vid.id || vid.fileId);
        sent += 1;
      } catch (err) {
        const retryMs = getRetryAfterMs(err);
        if (retryMs > 0) {
          await sleep(retryMs);
          try {
            await bot.telegram.sendVideo(chatId, vid.fileId, {
              caption,
              parse_mode: 'HTML',
              protect_content: protectContent,
              supports_streaming: true
            });
            recordVideoSent(chatId, vid.id || vid.fileId);
            sent += 1;
          } catch (retryErr) {
            if (isBlockedError(retryErr)) {
              deactivateClient(chatId, 'bot_blocked');
              blocked = true;
            }
            failed += 1;
          }
        } else {
          if (isBlockedError(err)) {
            deactivateClient(chatId, 'bot_blocked');
            blocked = true;
          }
          failed += 1;
        }
      }
    } else {
      const media = chunk.map((vid, idx) => {
        const item = {
          type: 'video',
          media: vid.fileId,
          supports_streaming: true
        };
        // Attach caption on first item of the batch so it displays cleanly under the album
        if (idx === 0) {
          const cap = buildVideoCaptionForUser(chatId, vid.caption || '');
          if (cap) {
            item.caption = cap;
            item.parse_mode = 'HTML';
          }
        }
        return item;
      });

      try {
        await bot.telegram.sendMediaGroup(chatId, media, { protect_content: protectContent });
        for (const vid of chunk) {
          recordVideoSent(chatId, vid.id || vid.fileId);
        }
        sent += chunk.length;
      } catch (err) {
        if (isBlockedError(err)) {
          deactivateClient(chatId, 'bot_blocked');
          blocked = true;
          failed += chunk.length;
          break;
        }

        const retryMs = getRetryAfterMs(err);
        if (retryMs > 0) {
          await sleep(retryMs);
          try {
            await bot.telegram.sendMediaGroup(chatId, media, { protect_content: protectContent });
            for (const vid of chunk) {
              recordVideoSent(chatId, vid.id || vid.fileId);
            }
            sent += chunk.length;
            if (i + MEDIA_GROUP_MAX < targetVideos.length && batchDelayMs > 0) {
              await sleep(batchDelayMs);
            }
            continue;
          } catch {}
        }

        // Fallback: send videos in this chunk individually so one bad fileId doesn't block valid ones
        for (const vid of chunk) {
          if (blocked) break;
          const caption = buildVideoCaptionForUser(chatId, vid.caption || '');
          try {
            await bot.telegram.sendVideo(chatId, vid.fileId, {
              caption,
              parse_mode: 'HTML',
              protect_content: protectContent,
              supports_streaming: true
            });
            recordVideoSent(chatId, vid.id || vid.fileId);
            sent += 1;
          } catch (singleErr) {
            if (isBlockedError(singleErr)) {
              deactivateClient(chatId, 'bot_blocked');
              blocked = true;
            }
            failed += 1;
          }
          if (singleDelayMs > 0) await sleep(singleDelayMs);
        }
      }
    }

    if (i + MEDIA_GROUP_MAX < targetVideos.length && !blocked && batchDelayMs > 0) {
      await sleep(batchDelayMs);
    }
  }

  if (sent > 0 && options.trackClaim !== false) {
    recordCollectionClaim(collection.code);
  }

  return {
    totalInCollection,
    attempted: targetVideos.length,
    sent,
    failed,
    lockedRemaining: Math.max(0, totalInCollection - sent),
    blocked
  };
}
