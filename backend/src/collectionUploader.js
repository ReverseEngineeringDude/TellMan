import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { addVideoToCollection, getCollectionByCode } from './collectionManager.js';
import { addChannelVideo } from './channelManager.js';

const MAX_TELEGRAM_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB standard Bot API limit
const MAX_TEXT_FILE_BYTES = 20 * 1024 * 1024; // 20 MB Telegram getFile limit
const DOWNLOAD_TIMEOUT_MS = 60 * 1000;
const BULK_CHANNEL_DELAY_MS = 3200; // ~18.7 msgs/min — safely under Telegram's 20/min same-channel limit
const SMALL_BATCH_DELAY_MS = 1000;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// In-memory tracker for background bulk upload jobs
const activeJobs = new Map();

export function isTextLinksDocument(doc) {
  if (!doc) return false;
  const name = String(doc.file_name || '').toLowerCase();
  const mime = String(doc.mime_type || '').toLowerCase();
  return name.endsWith('.txt') || mime === 'text/plain';
}

/**
 * Download a Telegram .txt document (via getFileLink) and extract all unique http/https links.
 */
export async function extractLinksFromTextDocument(bot, document) {
  if (!document?.file_id) {
    throw new Error('Missing document file_id.');
  }
  if (document.file_size && document.file_size > MAX_TEXT_FILE_BYTES) {
    throw new Error('Text file exceeds Telegram 20 MB bot download limit.');
  }

  const fileLink = await bot.telegram.getFileLink(document.file_id);
  const url = typeof fileLink === 'string' ? fileLink : fileLink?.href;
  if (!url) {
    throw new Error('Could not resolve download link for text file.');
  }

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download text file (HTTP ${res.status}).`);
  }
  const text = await res.text();
  return extractLinksFromText(text);
}

export function getActiveUploadJobs() {
  return Array.from(activeJobs.values());
}

export function getUploadJob(jobId) {
  return activeJobs.get(String(jobId)) || null;
}

export function cancelUploadJob(jobId) {
  const job = activeJobs.get(String(jobId));
  if (!job || job.status !== 'running') return null;
  job.cancelled = true;
  return job;
}

/**
 * Extract unique http/https URLs from multi-line text (one per line or space-separated).
 */
export function extractLinksFromText(text = '') {
  if (!text || typeof text !== 'string') return [];
  const matches = text.match(/https?:\/\/[^\s<>'"]+/gi) || [];
  const seen = new Set();
  const links = [];

  for (const raw of matches) {
    // Strip trailing sentence punctuation that users sometimes paste
    const cleaned = raw.replace(/[),.;]+$/, '').trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    links.push(cleaned);
  }
  return links;
}

/**
 * Basic SSRF protection: only allow public http/https URLs.
 */
export function isSafePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { safe: false, reason: 'Invalid URL format.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { safe: false, reason: 'Only http:// and https:// URLs are allowed.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { safe: false, reason: 'Private or local addresses are not allowed.' };
  }

  // Block RFC1918 / loopback / link-local IPv4 ranges
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return { safe: false, reason: 'Private IP ranges are not allowed.' };
    }
  }

  return { safe: true, url: parsed.toString() };
}

/**
 * Parse a Telegram post link (t.me/c/<id>/<msgId> or t.me/<username>/<msgId>).
 */
export function parseTelegramPostLink(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== 't.me' && host !== 'telegram.me' && host !== 'www.t.me') {
      return null;
    }

    const privateMatch = parsed.pathname.match(/^\/c\/(\d+)\/(\d+)/);
    if (privateMatch) {
      return {
        chatId: `-100${privateMatch[1]}`,
        messageId: parseInt(privateMatch[2], 10)
      };
    }

    const publicMatch = parsed.pathname.match(/^\/([a-zA-Z0-9_]{4,})\/(\d+)/);
    if (publicMatch && !['s', 'c', 'joinchat', 'addstickers', 'proxy', 'socks'].includes(publicMatch[1].toLowerCase())) {
      return {
        chatId: `@${publicMatch[1]}`,
        messageId: parseInt(publicMatch[2], 10)
      };
    }

    return null;
  } catch {
    return null;
  }
}

function getRetryAfterMs(err) {
  const retryAfterSec = err?.response?.parameters?.retry_after;
  if (typeof retryAfterSec === 'number' && retryAfterSec > 0) {
    return (retryAfterSec + 1) * 1000;
  }
  return 0;
}

function extractVideoFromSentMessage(msg) {
  if (!msg) return null;
  if (msg.video) return msg.video;
  if (msg.animation) return msg.animation;
  if (msg.document && (
    msg.document.mime_type?.startsWith('video/') ||
    msg.document.file_name?.match(/\.(mp4|mov|avi|mkv|webm|m4v)$/i)
  )) {
    return msg.document;
  }
  return null;
}

function guessExtensionFromUrlAndType(urlStr, contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('webm')) return '.webm';
  if (ct.includes('quicktime') || ct.includes('mov')) return '.mov';
  if (ct.includes('matroska') || ct.includes('mkv')) return '.mkv';
  if (ct.includes('mp4')) return '.mp4';

  try {
    const ext = path.extname(new URL(urlStr).pathname).toLowerCase();
    if (['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v'].includes(ext)) {
      return ext;
    }
  } catch {}
  return '.mp4';
}

/**
 * Stream-download a remote CDN video into a temporary file (up to 50 MB).
 */
export async function downloadUrlToTempFile(rawUrl, options = {}) {
  const maxBytes = options.maxBytes || MAX_TELEGRAM_UPLOAD_BYTES;
  const timeoutMs = options.timeoutMs || DOWNLOAD_TIMEOUT_MS;
  const safeCheck = isSafePublicUrl(rawUrl);
  if (!safeCheck.safe) {
    throw new Error(safeCheck.reason);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let tmpFilePath = null;

  try {
    const res = await fetch(safeCheck.url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; TellManBot/1.3)'
      }
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText || 'download failed'}`.trim());
    }

    // Re-validate final URL after any redirects
    if (res.url) {
      const finalCheck = isSafePublicUrl(res.url);
      if (!finalCheck.safe) {
        throw new Error(`Redirect blocked: ${finalCheck.reason}`);
      }
    }

    const contentLength = parseInt(res.headers.get('content-length') || '0', 10);
    if (contentLength > maxBytes) {
      throw new Error(`File too large (${(contentLength / 1024 / 1024).toFixed(1)} MB > 50 MB Telegram limit).`);
    }

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('text/html')) {
      throw new Error('Link returned an HTML webpage instead of a direct video file.');
    }

    const ext = guessExtensionFromUrlAndType(res.url || safeCheck.url, contentType);
    tmpFilePath = path.join(os.tmpdir(), `tellman_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);

    if (!res.body) {
      throw new Error('Empty response body from CDN.');
    }

    let downloaded = 0;
    const nodeStream = Readable.fromWeb(res.body);
    nodeStream.on('data', (chunk) => {
      downloaded += chunk.length;
      if (downloaded > maxBytes) {
        nodeStream.destroy(new Error('File exceeded 50 MB Telegram upload limit.'));
      }
    });

    await pipeline(nodeStream, fs.createWriteStream(tmpFilePath));

    return {
      filePath: tmpFilePath,
      sizeBytes: downloaded,
      cleanup: () => {
        if (tmpFilePath && fs.existsSync(tmpFilePath)) {
          try { fs.unlinkSync(tmpFilePath); } catch {}
        }
      }
    };
  } catch (err) {
    if (tmpFilePath && fs.existsSync(tmpFilePath)) {
      try { fs.unlinkSync(tmpFilePath); } catch {}
    }
    if (err.name === 'AbortError') {
      throw new Error('CDN download timed out.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function isTransientNetworkError(err) {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '').toUpperCase();
  const status = Number(err?.response?.error_code || 0);
  if ([500, 502, 503, 504].includes(status)) return true;
  if (['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNABORTED'].includes(code)) return true;
  return msg.includes('etimedout') || msg.includes('econnreset') || msg.includes('fetch failed') || msg.includes('socket hang up') || msg.includes('bad gateway') || msg.includes('gateway time-out');
}

async function sendWithRetry(fn, maxRetries = 5) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      const retryMs = getRetryAfterMs(err);
      if (retryMs > 0 && attempt <= maxRetries) {
        // Respect Telegram's exact retry_after + 2s safety buffer
        await sleep(retryMs + 1000);
        continue;
      }
      if (isTransientNetworkError(err) && attempt <= maxRetries) {
        const backoffMs = Math.min(30000, 2000 * attempt);
        await sleep(backoffMs);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Upload a single direct CDN URL (or Telegram post link) into the DB channel,
 * index it into the main catalog, and append it to the target secret collection.
 */
export async function uploadSingleLinkToDbChannel(bot, rawUrl, options = {}) {
  const {
    dbChannelId,
    collectionCode,
    collectionTitle = '',
    fallbackChatId = null,
    caption = ''
  } = options;

  const targetChannelId = dbChannelId || fallbackChatId;
  if (!targetChannelId) {
    return { url: rawUrl, ok: false, error: 'No DB channel configured (set channelId in /settings).' };
  }

  // Skip if this exact sourceUrl is already inside the collection
  const existingCol = getCollectionByCode(collectionCode);
  if (existingCol?.videos?.some(v => v.sourceUrl && v.sourceUrl === rawUrl)) {
    return { url: rawUrl, ok: true, status: 'duplicate', added: false };
  }

  const tgLink = parseTelegramPostLink(rawUrl);
  const uploadCaption = caption || (collectionTitle ? `${collectionTitle}` : '');
  let sentMsg = null;
  let method = 'url';

  try {
    if (tgLink) {
      // Forward Telegram post into DB channel so Telegram returns the permanent file_id
      method = 'telegram_link';
      sentMsg = await sendWithRetry(() =>
        bot.telegram.forwardMessage(targetChannelId, tgLink.chatId, tgLink.messageId)
      );
    } else {
      const safeCheck = isSafePublicUrl(rawUrl);
      if (!safeCheck.safe) {
        return { url: rawUrl, ok: false, error: safeCheck.reason };
      }

      // Attempt 1: Let Telegram fetch the direct CDN link directly (fast, zero disk/RAM)
      try {
        sentMsg = await sendWithRetry(() =>
          bot.telegram.sendVideo(targetChannelId, safeCheck.url, {
            caption: uploadCaption || undefined,
            supports_streaming: true
          })
        );
      } catch (urlErr) {
        // Attempt 2: Stream-download to temp file (up to 50 MB) and upload directly
        method = 'stream_upload';
        const downloadFn = options.downloadFn || downloadUrlToTempFile;
        const downloaded = await downloadFn(safeCheck.url);
        try {
          sentMsg = await sendWithRetry(() =>
            bot.telegram.sendVideo(
              targetChannelId,
              { source: downloaded.filePath },
              {
                caption: uploadCaption || undefined,
                supports_streaming: true
              }
            )
          );
        } finally {
          downloaded.cleanup();
        }
      }
    }

    const media = extractVideoFromSentMessage(sentMsg);
    if (!media?.file_id) {
      return { url: rawUrl, ok: false, error: 'Message was sent, but did not contain a playable video file.' };
    }

    // 1. Add to target secret collection
    const colRes = addVideoToCollection(collectionCode, {
      fileId: media.file_id,
      fileUniqueId: media.file_unique_id || null,
      channelId: String(targetChannelId),
      messageId: sentMsg.message_id || null,
      caption: sentMsg.caption || uploadCaption || '',
      duration: media.duration || 0,
      width: media.width || null,
      height: media.height || null,
      sourceUrl: rawUrl
    });

    // 2. Also index in the main DB channel catalog (Telegram doesn't emit channel_post for bot's own sends)
    addChannelVideo({
      fileId: media.file_id,
      fileUniqueId: media.file_unique_id || null,
      channelId: String(targetChannelId),
      messageId: sentMsg.message_id || null,
      caption: sentMsg.caption || uploadCaption || '',
      duration: media.duration || 0,
      width: media.width || null,
      height: media.height || null,
      sourceType: tgLink ? 'collection_tg_link' : 'collection_cdn_upload'
    });

    if (!colRes.ok) {
      return { url: rawUrl, ok: false, error: colRes.error };
    }

    return {
      url: rawUrl,
      ok: true,
      status: colRes.added ? 'uploaded' : 'duplicate',
      added: Boolean(colRes.added),
      method,
      fileId: media.file_id,
      messageId: sentMsg.message_id || null,
      total: colRes.total
    };
  } catch (err) {
    return {
      url: rawUrl,
      ok: false,
      error: err?.description || err?.message || 'Upload failed.'
    };
  }
}

/**
 * Process a batch of CDN/video links sequentially so every link is uploaded to the DB channel
 * and added to the target collection with resilient error isolation.
 */
export async function uploadLinksBatchToCollection(bot, links, options = {}) {
  const {
    dbChannelId,
    collectionCode,
    collectionTitle = '',
    fallbackChatId = null,
    onProgress = null,
    delayMs = links.length > 10 ? BULK_CHANNEL_DELAY_MS : SMALL_BATCH_DELAY_MS,
    downloadFn = null,
    shouldCancel = null
  } = options;

  const summary = {
    total: links.length,
    uploaded: 0,
    duplicates: 0,
    failed: 0,
    cancelled: false,
    details: []
  };

  for (let i = 0; i < links.length; i++) {
    if (typeof shouldCancel === 'function' && shouldCancel()) {
      summary.cancelled = true;
      break;
    }

    const url = links[i];
    const result = await uploadSingleLinkToDbChannel(bot, url, {
      dbChannelId,
      collectionCode,
      collectionTitle,
      fallbackChatId,
      downloadFn
    });

    summary.details.push(result);
    if (result.ok) {
      if (result.status === 'duplicate') {
        summary.duplicates += 1;
      } else {
        summary.uploaded += 1;
      }
    } else {
      summary.failed += 1;
    }

    if (typeof onProgress === 'function') {
      await Promise.resolve(onProgress(i + 1, links.length, summary, result)).catch(() => {});
    }

    // Do NOT sleep after skipping a duplicate (zero Telegram API call was made!)
    const shouldSleep = result.status !== 'duplicate' && i + 1 < links.length && delayMs > 0;
    if (shouldSleep) {
      await sleep(delayMs);
    }
  }

  return summary;
}

/**
 * Start a non-blocking, rate-limit-safe background bulk upload job for 100+ / unlimited links.
 * Returns the job object immediately so Telegraf polling is never stalled.
 */
export function startBulkLinksUploadJob(bot, links, options = {}) {
  const {
    dbChannelId,
    collectionCode,
    collectionTitle = '',
    fallbackChatId = null,
    delayMs = links.length > 10 ? BULK_CHANNEL_DELAY_MS : SMALL_BATCH_DELAY_MS,
    downloadFn = null,
    onProgress = null,
    onComplete = null
  } = options;

  const jobId = crypto.randomBytes(6).toString('hex');
  const existingCol = getCollectionByCode(collectionCode);
  const existingUrls = new Set(
    (existingCol?.videos || []).map(v => v.sourceUrl).filter(Boolean)
  );
  const newCount = links.filter(u => !existingUrls.has(u)).length;
  const estimatedMinutes = Math.max(1, Math.ceil((newCount * Math.max(delayMs, 1000)) / 60000));

  const job = {
    jobId,
    collectionCode: String(collectionCode || '').toUpperCase(),
    collectionTitle,
    total: links.length,
    newCount,
    done: 0,
    uploaded: 0,
    duplicates: 0,
    failed: 0,
    status: 'running',
    cancelled: false,
    delayMs,
    estimatedMinutes,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    completionPromise: null
  };

  activeJobs.set(jobId, job);

  let lastProgressAt = 0;
  job.completionPromise = uploadLinksBatchToCollection(bot, links, {
    dbChannelId,
    collectionCode: job.collectionCode,
    collectionTitle,
    fallbackChatId,
    delayMs,
    downloadFn,
    shouldCancel: () => job.cancelled,
    onProgress: async (done, total, partial, lastResult) => {
      job.done = done;
      job.uploaded = partial.uploaded;
      job.duplicates = partial.duplicates;
      job.failed = partial.failed;

      const now = Date.now();
      const shouldNotify = done === total || done % 10 === 0 || (now - lastProgressAt) >= 20000;
      if (shouldNotify && typeof onProgress === 'function') {
        lastProgressAt = now;
        await Promise.resolve(onProgress(done, total, partial, lastResult, job)).catch(() => {});
      }
    }
  })
    .then(async (summary) => {
      job.status = summary.cancelled ? 'cancelled' : 'completed';
      job.finishedAt = new Date().toISOString();
      job.summary = summary;
      if (typeof onComplete === 'function') {
        await Promise.resolve(onComplete(summary, job)).catch(() => {});
      }
      // Remove completed job after 10 minutes to free memory
      setTimeout(() => activeJobs.delete(jobId), 10 * 60 * 1000).unref?.();
      return summary;
    })
    .catch(async (err) => {
      job.status = 'failed';
      job.error = err?.message || 'Unexpected job failure.';
      job.finishedAt = new Date().toISOString();
      if (typeof onComplete === 'function') {
        await Promise.resolve(onComplete({
          total: job.total,
          uploaded: job.uploaded,
          duplicates: job.duplicates,
          failed: job.failed,
          cancelled: false,
          error: job.error,
          details: []
        }, job)).catch(() => {});
      }
      setTimeout(() => activeJobs.delete(jobId), 10 * 60 * 1000).unref?.();
    });

  return job;
}
