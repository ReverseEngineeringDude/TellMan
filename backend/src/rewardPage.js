/**
 * Generates the Telegram Mini App HTML page for Rewarded Ads (/reward).
 * Supports Testing Phase Simulator ('test'), plus plug-and-play SDK hooks
 * for 'adsgram' and 'monetag'.
 */
export function renderRewardPage(settings = {}) {
  const safeConfig = {
    adsEnabled: settings.adsEnabled !== false,
    adProvider: ['test', 'adsgram', 'monetag'].includes(String(settings.adProvider || 'test').toLowerCase())
      ? String(settings.adProvider || 'test').toLowerCase()
      : 'test',
    adBlockId: String(settings.adBlockId || ''),
    bonusVideosPerAd: Number(settings.bonusVideosPerAd) || 2,
    maxAdRewardsPerDay: Number(settings.maxAdRewardsPerDay) || 5,
    adCooldownSeconds: Number(settings.adCooldownSeconds) || 30,
    adTestDurationSeconds: Number(settings.adTestDurationSeconds) || 5,
    stars1DayPrice: Number(settings.stars1DayPrice) || 50
  };

  const jsonConfig = JSON.stringify(safeConfig).replace(/</g, '\\u003c');
  const providerLabel = safeConfig.adProvider === 'adsgram'
    ? 'ADSGRAM'
    : (safeConfig.adProvider === 'monetag' ? 'MONETAG' : 'TEST MODE');
  const safeZoneId = safeConfig.adBlockId.replace(/[^a-zA-Z0-9_]/g, '');
  const headSdkTag = (safeConfig.adProvider === 'monetag' && safeZoneId)
    ? `<script>window.__monetagState='loading';</script>\n  <script src="https://libtl.com/sdk.js" data-zone="${safeZoneId}" data-sdk="show_${safeZoneId}" async onload="window.__monetagState='loaded'" onerror="window.__monetagState='error'"></script>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>TellMan Free Video Rewards</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  ${headSdkTag}
  <style>
    :root {
      --bg: var(--tg-theme-bg-color, #0b1120);
      --card: var(--tg-theme-secondary-bg-color, #141e33);
      --border: rgba(148, 163, 184, 0.16);
      --text: var(--tg-theme-text-color, #f1f5f9);
      --muted: var(--tg-theme-hint-color, #94a3b8);
      --accent: var(--tg-theme-button-color, #0ea5e9);
      --accent-text: var(--tg-theme-button-text-color, #ffffff);
      --success: #10b981;
      --warning: #f59e0b;
      --danger: #ef4444;
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      -webkit-tap-highlight-color: transparent;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    }
    body {
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      padding: 18px 16px 28px;
      display: flex;
      flex-direction: column;
      align-items: center;
    }
    .wrap {
      width: 100%;
      max-width: 440px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 2px 2px 4px;
    }
    .title-group h1 {
      font-size: 1.2rem;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .title-group p {
      font-size: 0.8rem;
      color: var(--muted);
      margin-top: 2px;
    }
    .badge {
      font-size: 0.68rem;
      font-weight: 700;
      letter-spacing: 0.06em;
      padding: 5px 10px;
      border-radius: 999px;
      background: rgba(245, 158, 11, 0.14);
      color: var(--warning);
      border: 1px solid rgba(245, 158, 11, 0.35);
      white-space: nowrap;
    }
    .badge.live {
      background: rgba(16, 185, 129, 0.14);
      color: var(--success);
      border-color: rgba(16, 185, 129, 0.35);
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 16px;
    }
    .stats-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    .stat-box {
      background: rgba(15, 23, 42, 0.35);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px;
      text-align: center;
    }
    .stat-value {
      font-size: 1.6rem;
      font-weight: 700;
      line-height: 1.15;
    }
    .stat-label {
      font-size: 0.74rem;
      color: var(--muted);
      margin-top: 4px;
    }
    .notice {
      font-size: 0.84rem;
      line-height: 1.45;
      color: var(--muted);
    }
    .notice strong {
      color: var(--text);
    }
    .btn {
      width: 100%;
      border: none;
      border-radius: 12px;
      padding: 14px 16px;
      font-size: 0.96rem;
      font-weight: 700;
      cursor: pointer;
      transition: transform 0.1s ease, opacity 0.15s ease;
    }
    .btn:active {
      transform: scale(0.98);
    }
    .btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
      transform: none;
    }
    .btn-primary {
      background: var(--accent);
      color: var(--accent-text);
    }
    .btn-success {
      background: var(--success);
      color: #06281e;
    }
    .btn-secondary {
      background: transparent;
      color: var(--text);
      border: 1px solid var(--border);
    }
    .ad-stage {
      display: none;
      flex-direction: column;
      gap: 12px;
      text-align: center;
    }
    .ad-stage.visible {
      display: flex;
    }
    .sponsor-box {
      border: 1px dashed rgba(56, 189, 248, 0.45);
      border-radius: 14px;
      padding: 24px 16px;
      background: linear-gradient(145deg, rgba(14, 165, 233, 0.1), rgba(99, 102, 241, 0.08));
    }
    .sponsor-tag {
      font-size: 0.7rem;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: #38bdf8;
      font-weight: 700;
      margin-bottom: 8px;
    }
    .sponsor-title {
      font-size: 1.05rem;
      font-weight: 700;
      margin-bottom: 6px;
    }
    .sponsor-desc {
      font-size: 0.82rem;
      color: var(--muted);
      line-height: 1.4;
    }
    .timer-num {
      font-size: 2rem;
      font-weight: 800;
      margin-top: 14px;
      color: #38bdf8;
    }
    .progress-track {
      width: 100%;
      height: 8px;
      background: rgba(148, 163, 184, 0.2);
      border-radius: 999px;
      overflow: hidden;
      margin-top: 10px;
    }
    .progress-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #0ea5e9, #10b981);
      transition: width 0.15s linear;
    }
    .alert {
      display: none;
      border-radius: 12px;
      padding: 12px 14px;
      font-size: 0.85rem;
      line-height: 1.4;
    }
    .alert.visible {
      display: block;
    }
    .alert.error {
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(239, 68, 68, 0.35);
      color: #fca5a5;
    }
    .alert.success {
      background: rgba(16, 185, 129, 0.14);
      border: 1px solid rgba(16, 185, 129, 0.35);
      color: #6ee7b7;
    }
    .alert.info {
      background: rgba(14, 165, 233, 0.14);
      border: 1px solid rgba(14, 165, 233, 0.35);
      color: #7dd3fc;
    }
    .outside-box {
      display: none;
      text-align: center;
      padding: 24px 16px;
    }
    .outside-box.visible {
      display: block;
    }
    .footer-note {
      text-align: center;
      font-size: 0.75rem;
      color: var(--muted);
      line-height: 1.4;
      margin-top: 4px;
    }
    .hidden {
      display: none !important;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header">
      <div class="title-group">
        <h1>Free Video Rewards</h1>
        <p>Watch a short sponsor clip to unlock bonus videos</p>
      </div>
      <span id="providerBadge" class="badge ${safeConfig.adProvider === 'test' ? '' : 'live'}">${providerLabel}</span>
    </div>

    <div id="outsideTelegram" class="card outside-box">
      <h2 style="font-size: 1.05rem; margin-bottom: 8px;">Open Inside Telegram</h2>
      <p class="notice">
        This rewards page verifies your account securely through Telegram Mini Apps.
        Please open it from your bot chat (<strong>@chugan_video_bot</strong>) by tapping
        <strong>Watch Ad</strong>.
      </p>
    </div>

    <div id="appContent" class="hidden" style="display: flex; flex-direction: column; gap: 14px;">
      <div class="card">
        <div class="stats-grid">
          <div class="stat-box">
            <div id="bonusBalance" class="stat-value">0</div>
            <div class="stat-label">Bonus Videos</div>
          </div>
          <div class="stat-box">
            <div id="todayUsage" class="stat-value">0 / ${safeConfig.maxAdRewardsPerDay}</div>
            <div class="stat-label">Ads Today</div>
          </div>
        </div>
        <p id="statusLine" class="notice" style="margin-top: 12px; text-align: center;">
          Loading your reward status...
        </p>
      </div>

      <div id="alertBox" class="alert"></div>

      <div id="adStage" class="card ad-stage">
        <div class="sponsor-box">
          <div id="sponsorTag" class="sponsor-tag">Sponsored Test Preview</div>
          <div id="sponsorTitle" class="sponsor-title">TellMan Premium Pass</div>
          <div id="sponsorDesc" class="sponsor-desc">
            Skip ads and unlock unlimited videos plus save &amp; forward access for ${safeConfig.stars1DayPrice} Telegram Stars per 24 hours.
          </div>
          <div id="timerNum" class="timer-num">${safeConfig.adTestDurationSeconds}s</div>
          <div class="progress-track">
            <div id="progressFill" class="progress-fill"></div>
          </div>
        </div>
        <button id="claimBtn" class="btn btn-success hidden" type="button">Claim +${safeConfig.bonusVideosPerAd} Bonus Videos</button>
      </div>

      <button id="watchBtn" class="btn btn-primary" type="button" disabled>
        Watch Ad (+${safeConfig.bonusVideosPerAd} Videos)
      </button>

      <button id="cancelAdBtn" class="btn btn-secondary hidden" type="button">
        Cancel &amp; Retry
      </button>

      <button id="closeBtn" class="btn btn-secondary hidden" type="button">
        Back to Bot &amp; Watch Video
      </button>

      <p class="footer-note">
        Bonus videos never expire and are used automatically after your daily free limit is reached.
      </p>
    </div>
  </div>

  <script>
    const INITIAL_CONFIG = ${jsonConfig};
    const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
    const initData = tg ? (tg.initData || '') : '';

    const el = {
      outside: document.getElementById('outsideTelegram'),
      content: document.getElementById('appContent'),
      badge: document.getElementById('providerBadge'),
      bonus: document.getElementById('bonusBalance'),
      today: document.getElementById('todayUsage'),
      statusLine: document.getElementById('statusLine'),
      alert: document.getElementById('alertBox'),
      adStage: document.getElementById('adStage'),
      timerNum: document.getElementById('timerNum'),
      progressFill: document.getElementById('progressFill'),
      claimBtn: document.getElementById('claimBtn'),
      watchBtn: document.getElementById('watchBtn'),
      cancelAdBtn: document.getElementById('cancelAdBtn'),
      closeBtn: document.getElementById('closeBtn')
    };

    let cooldownTimer = null;
    let slowAdTimer = null;
    let activeSessionId = null;
    let prewarmedSession = null;
    let currentRunId = 0;
    let isBusy = false;

    function showAlert(type, message) {
      el.alert.className = 'alert visible ' + type;
      el.alert.textContent = message;
    }

    function clearAlert() {
      el.alert.className = 'alert';
      el.alert.textContent = '';
    }

    function updateBadge(provider) {
      if (provider === 'adsgram') {
        el.badge.textContent = 'ADSGRAM';
        el.badge.className = 'badge live';
      } else if (provider === 'monetag') {
        el.badge.textContent = 'MONETAG';
        el.badge.className = 'badge live';
      } else {
        el.badge.textContent = 'TEST MODE';
        el.badge.className = 'badge';
      }
    }

    function applyStatus(status) {
      if (!status) return;
      updateBadge(status.provider || INITIAL_CONFIG.adProvider);
      el.bonus.textContent = String(status.bonusVideos || 0);
      el.today.textContent = (status.usedToday || 0) + ' / ' + (status.maxPerDay || 0);

      if (cooldownTimer) {
        clearInterval(cooldownTimer);
        cooldownTimer = null;
      }

      const bonusPerAd = status.bonusVideosPerAd || INITIAL_CONFIG.bonusVideosPerAd;
      el.claimBtn.textContent = 'Claim +' + bonusPerAd + ' Bonus Videos';

      if (!status.enabled) {
        el.statusLine.textContent = 'Rewarded ads are currently paused. Please check back later.';
        el.watchBtn.disabled = true;
        el.watchBtn.textContent = 'Ads Unavailable';
        return;
      }

      if (status.remainingToday <= 0) {
        el.statusLine.textContent = 'Daily limit reached. Come back after 24 hours or upgrade to Premium.';
        el.watchBtn.disabled = true;
        el.watchBtn.textContent = 'Daily Limit Reached';
        return;
      }

      if (status.cooldownRemainingSeconds > 0) {
        let remaining = status.cooldownRemainingSeconds;
        el.watchBtn.disabled = true;
        el.watchBtn.textContent = 'Next ad in ' + remaining + 's';
        el.statusLine.textContent = 'Short cooldown active between rewards.';
        cooldownTimer = setInterval(() => {
          remaining -= 1;
          if (remaining <= 0) {
            clearInterval(cooldownTimer);
            cooldownTimer = null;
            el.watchBtn.disabled = false;
            el.watchBtn.textContent = 'Watch Ad (+' + bonusPerAd + ' Videos)';
            el.statusLine.textContent = status.remainingToday + ' reward(s) remaining today.';
          } else {
            el.watchBtn.textContent = 'Next ad in ' + remaining + 's';
          }
        }, 1000);
        return;
      }

      el.watchBtn.disabled = isBusy;
      el.watchBtn.textContent = 'Watch Ad (+' + bonusPerAd + ' Videos)';
      el.statusLine.textContent = status.remainingToday + ' reward(s) remaining today. Each ad grants +' + bonusPerAd + ' videos.';
    }

    async function apiPost(url, payload) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        const err = new Error(data.error || 'Request failed. Please try again.');
        err.data = data;
        throw err;
      }
      return data;
    }

    function withTimeout(promise, timeoutMs, message) {
      let timerId;
      return Promise.race([
        promise.finally(() => clearTimeout(timerId)),
        new Promise((_, reject) => {
          timerId = setTimeout(() => reject(new Error(message)), timeoutMs);
        })
      ]);
    }

    function clearSlowAdTimers() {
      if (slowAdTimer) {
        clearTimeout(slowAdTimer);
        slowAdTimer = null;
      }
      el.cancelAdBtn.classList.add('hidden');
    }

    function loadScriptOnce(src, attrs = {}, timeoutMs = 8000) {
      return new Promise((resolve, reject) => {
        const isMonetag = src.includes('libtl.com/sdk.js');
        const existing = document.querySelector('script[src="' + src + '"]');
        if (existing) {
          if (isMonetag && window.__monetagState === 'error') {
            existing.remove();
            window.__monetagState = 'loading';
          } else {
            return resolve();
          }
        }
        let settled = false;
        const done = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };
        const timer = setTimeout(() => {
          if (isMonetag) window.__monetagState = 'error';
          done(new Error('Ad server timed out (' + src.replace('https://', '').replace('http://', '').split('/')[0] + '). Disable ad blockers/VPN or Private DNS and try again.'));
        }, timeoutMs);
        const s = document.createElement('script');
        s.src = src;
        s.async = true;
        Object.keys(attrs).forEach((k) => s.setAttribute(k, attrs[k]));
        s.onload = () => {
          if (isMonetag) window.__monetagState = 'loaded';
          done();
        };
        s.onerror = () => {
          if (isMonetag) window.__monetagState = 'error';
          done(new Error('Failed to load ad SDK. Disable ad blockers/VPN or Private DNS and try again.'));
        };
        document.head.appendChild(s);
      });
    }

    async function runTestSimulator(durationSeconds) {
      el.adStage.classList.add('visible');
      el.claimBtn.classList.add('hidden');
      const totalMs = durationSeconds * 1000;
      const started = Date.now();

      await new Promise((resolve) => {
        const tick = setInterval(() => {
          const elapsed = Date.now() - started;
          const pct = Math.min(100, (elapsed / totalMs) * 100);
          const rem = Math.max(0, Math.ceil((totalMs - elapsed) / 1000));
          el.progressFill.style.width = pct + '%';
          el.timerNum.textContent = rem > 0 ? (rem + 's') : 'Done';
          if (elapsed >= totalMs + 200) {
            clearInterval(tick);
            resolve();
          }
        }, 100);
      });
    }

    async function runAdsgram(blockId) {
      await loadScriptOnce('https://sad.adsgram.ai/js/sad.min.js', {}, 8000);
      if (!window.Adsgram || typeof window.Adsgram.init !== 'function') {
        throw new Error('Adsgram SDK did not initialize.');
      }
      const adController = window.Adsgram.init({ blockId: String(blockId) });
      await withTimeout(
        Promise.resolve(adController.show()),
        45000,
        'Adsgram ad timed out. Please try again.'
      );
    }

    function waitForGlobalFn(fnName, timeoutMs = 8000) {
      return new Promise((resolve, reject) => {
        if (typeof window[fnName] === 'function') return resolve(window[fnName]);
        if (window.__monetagState === 'error') {
          return reject(new Error('Monetag SDK could not be loaded (blocked by network, VPN, or Private DNS). Try mobile data or disable ad blockers.'));
        }
        const started = Date.now();
        const timer = setInterval(() => {
          if (typeof window[fnName] === 'function') {
            clearInterval(timer);
            resolve(window[fnName]);
          } else if (window.__monetagState === 'error') {
            clearInterval(timer);
            reject(new Error('Monetag SDK could not be loaded (blocked by network, VPN, or Private DNS). Try mobile data or disable ad blockers.'));
          } else if (Date.now() - started >= timeoutMs) {
            clearInterval(timer);
            reject(new Error('Monetag SDK did not respond in time (libtl.com). Disable ad blockers/VPN/Private DNS or switch to mobile data and retry.'));
          }
        }, 100);
      });
    }

    async function ensureMonetagFn(zoneId) {
      const safeId = String(zoneId).replace(/[^a-zA-Z0-9_]/g, '');
      const fnName = 'show_' + safeId;
      if (typeof window[fnName] === 'function') return window[fnName];
      await loadScriptOnce('https://libtl.com/sdk.js', { 'data-zone': safeId, 'data-sdk': fnName }, 8000);
      return await waitForGlobalFn(fnName, 8000);
    }

    function invokeMonetagShow(showFn) {
      clearSlowAdTimers();
      slowAdTimer = setTimeout(() => {
        el.cancelAdBtn.classList.remove('hidden');
        showAlert('info', 'Ad is taking longer than usual. If no ad appears, your network or ISP may be blocking Monetag (libtl.com). You can tap Cancel & Retry.');
      }, 8000);

      let callPromise;
      try {
        callPromise = Promise.resolve(showFn());
      } catch (err) {
        callPromise = Promise.reject(err);
      }

      return withTimeout(
        callPromise,
        45000,
        'Monetag ad timed out with no response. Please try again on mobile data or with ad blockers/VPN disabled.'
      ).finally(() => {
        clearSlowAdTimers();
      });
    }

    async function prewarmMonetagSession(status) {
      if (!status || !status.canWatch || status.provider !== 'monetag') return;
      if (prewarmedSession && Date.now() < new Date(prewarmedSession.expiresAt).getTime() - 15000) {
        return;
      }
      try {
        const s = await apiPost('/api/ads/start', { initData });
        if (s && s.sessionId && s.provider === 'monetag') {
          prewarmedSession = s;
        }
      } catch {}
    }

    async function claimReward(sessionId) {
      try {
        const result = await apiPost('/api/ads/complete', { initData, sessionId });
        activeSessionId = null;
        prewarmedSession = null;
        el.adStage.classList.remove('visible');
        el.claimBtn.classList.add('hidden');
        el.closeBtn.classList.remove('hidden');
        showAlert('success', 'Reward added: +' + result.awarded + ' bonus video(s)! You now have ' + result.bonusVideos + ' bonus video(s).');
        if (tg && tg.HapticFeedback) {
          tg.HapticFeedback.notificationOccurred('success');
        }
        applyStatus(result.status);
        prewarmMonetagSession(result.status);
      } catch (err) {
        el.claimBtn.classList.remove('hidden');
        showAlert('error', err.message || 'Could not claim reward.');
        if (err.data && err.data.status) {
          applyStatus(err.data.status);
        }
      }
    }

    function cancelActiveAd() {
      currentRunId += 1;
      clearSlowAdTimers();
      el.adStage.classList.remove('visible');
      isBusy = false;
      activeSessionId = null;
      showAlert('info', 'Ad cancelled. If Monetag ads keep hanging on this network, try mobile data or disable ad blockers / Private DNS.');
      refreshStatus();
    }

    async function onWatchClick() {
      if (isBusy) return;
      const runId = ++currentRunId;
      isBusy = true;
      clearAlert();
      clearSlowAdTimers();
      el.watchBtn.disabled = true;
      el.closeBtn.classList.add('hidden');

      try {
        // Fast synchronous path for Monetag: preserves Telegram WebView user gesture!
        const zoneId = String(INITIAL_CONFIG.adBlockId || '').replace(/[^a-zA-Z0-9_]/g, '');
        const monetagFn = (INITIAL_CONFIG.adProvider === 'monetag' && zoneId && typeof window['show_' + zoneId] === 'function')
          ? window['show_' + zoneId]
          : null;
        const validPrewarmed = (
          prewarmedSession &&
          prewarmedSession.provider === 'monetag' &&
          Date.now() < new Date(prewarmedSession.expiresAt).getTime() - 10000
        ) ? prewarmedSession : null;

        if (monetagFn && validPrewarmed) {
          prewarmedSession = null;
          activeSessionId = validPrewarmed.sessionId;
          el.watchBtn.textContent = 'Loading Monetag ad...';
          // Call show_<zoneId>() synchronously inside click handler!
          await invokeMonetagShow(monetagFn);
          if (runId !== currentRunId) return;
        } else {
          el.watchBtn.textContent = 'Starting ad...';
          const session = await apiPost('/api/ads/start', { initData });
          if (runId !== currentRunId) return;
          activeSessionId = session.sessionId;
          applyStatus(session.status);
          el.watchBtn.disabled = true;

          if (session.provider === 'adsgram') {
            el.watchBtn.textContent = 'Loading Adsgram ad...';
            await runAdsgram(session.blockId);
          } else if (session.provider === 'monetag') {
            el.watchBtn.textContent = 'Loading Monetag ad...';
            const showFn = await ensureMonetagFn(session.blockId);
            if (runId !== currentRunId) return;
            await invokeMonetagShow(showFn);
          } else {
            el.watchBtn.textContent = 'Playing test ad...';
            await runTestSimulator(session.durationSeconds || INITIAL_CONFIG.adTestDurationSeconds);
          }
          if (runId !== currentRunId) return;
        }

        el.watchBtn.textContent = 'Verifying reward...';
        await claimReward(activeSessionId);
      } catch (err) {
        if (runId !== currentRunId) return;
        clearSlowAdTimers();
        el.adStage.classList.remove('visible');
        const msg = (err && err.message) ? err.message : 'Ad could not be completed. No ads available or blocked by network.';
        showAlert('error', msg);
        if (err && err.data && err.data.status) {
          applyStatus(err.data.status);
        } else {
          await refreshStatus();
        }
      } finally {
        if (runId === currentRunId) {
          clearSlowAdTimers();
          isBusy = false;
          if (
            el.watchBtn.textContent === 'Starting ad...' ||
            el.watchBtn.textContent === 'Loading Monetag ad...' ||
            el.watchBtn.textContent === 'Loading Adsgram ad...' ||
            el.watchBtn.textContent === 'Verifying reward...'
          ) {
            refreshStatus();
          }
        }
      }
    }

    async function refreshStatus() {
      try {
        const data = await apiPost('/api/ads/status', { initData });
        applyStatus(data.status);
        prewarmMonetagSession(data.status);
      } catch (err) {
        showAlert('error', err.message || 'Unable to verify your Telegram session.');
        el.statusLine.textContent = 'Please close and reopen from Telegram.';
        el.watchBtn.disabled = true;
      }
    }

    function boot() {
      if (tg) {
        tg.ready();
        tg.expand();
      }

      if (!initData) {
        el.outside.classList.add('visible');
        el.content.classList.add('hidden');
        return;
      }

      el.outside.classList.remove('visible');
      el.content.classList.remove('hidden');

      el.watchBtn.addEventListener('click', onWatchClick);
      el.cancelAdBtn.addEventListener('click', cancelActiveAd);
      el.claimBtn.addEventListener('click', () => {
        if (activeSessionId) claimReward(activeSessionId);
      });
      el.closeBtn.addEventListener('click', () => {
        if (tg && typeof tg.close === 'function') {
          tg.close();
        }
      });

      refreshStatus();
    }

    boot();
  </script>
</body>
</html>`;
}
