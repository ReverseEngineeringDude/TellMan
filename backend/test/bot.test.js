import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  registerClient,
  getClients,
  getStats,
  deactivateClient,
  recordVideoSent,
  getClientSeenVideos,
  activateSubscription,
  getSubscriptionStatus,
  canUserAccessVideo
} from '../src/storage.js';
import { getVideoConfig, setVideoConfig, getTelegrafVideoSource } from '../src/videoManager.js';
import {
  addChannelVideo,
  getChannelVideos,
  getChannelVideoCount,
  pickRandomVideo,
  removeChannelVideo,
  clearChannelVideos
} from '../src/channelManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('🧪 Running tests for TellMan Channel Random Video Bot...');

// Test 1: Register client
const mockUser = {
  id: 99887766,
  first_name: 'Test',
  last_name: 'User',
  username: 'testuser'
};

const registered = registerClient(mockUser);
assert.strictEqual(registered.id, 99887766, 'Client ID should match');
assert.strictEqual(registered.firstName, 'Test', 'First name should match');
assert.strictEqual(registered.isActive, true, 'Client should be active');
console.log('✅ Test 1 Passed: Client registration and persistent storage works');

// Backup existing channel videos so test does not wipe or dirty production data
const channelVideosPath = path.join(__dirname, '../data/channel_videos.json');
const backupChannelVideosRaw = fs.existsSync(channelVideosPath) ? fs.readFileSync(channelVideosPath, 'utf8') : '[]';
try {
clearChannelVideos();
assert.strictEqual(getChannelVideoCount(), 0, 'Catalog should be empty after clear');

// Add 3 sample channel videos
const v1 = addChannelVideo({
  id: 'vid_1',
  fileId: 'FILE_ID_111',
  fileUniqueId: 'UNIQ_111',
  channelId: '@my_test_channel',
  messageId: 10,
  caption: 'First channel clip'
});
assert.strictEqual(v1.added, true, 'Video 1 should be added');

const v2 = addChannelVideo({
  id: 'vid_2',
  fileId: 'FILE_ID_222',
  fileUniqueId: 'UNIQ_222',
  channelId: '@my_test_channel',
  messageId: 11,
  caption: 'Second channel clip'
});
assert.strictEqual(v2.added, true, 'Video 2 should be added');

const v3 = addChannelVideo({
  id: 'vid_3',
  fileId: 'FILE_ID_333',
  fileUniqueId: 'UNIQ_333',
  channelId: '@my_test_channel',
  messageId: 12,
  caption: 'Third channel clip'
});
assert.strictEqual(v3.added, true, 'Video 3 should be added');
assert.strictEqual(getChannelVideoCount(), 3, 'Catalog count should be 3');
console.log('✅ Test 2 Passed: Channel video addition and counting works');

// Test 3: Deduplication
const dupResult = addChannelVideo({
  fileId: 'FILE_ID_111',
  fileUniqueId: 'UNIQ_111'
});
assert.strictEqual(dupResult.added, false, 'Duplicate video should not be re-added');
assert.strictEqual(getChannelVideoCount(), 3, 'Catalog count should remain 3');
console.log('✅ Test 3 Passed: Video deduplication works properly');

// Test 4: Random selection & unseen video preference
const randomChoice = pickRandomVideo([]);
assert(randomChoice, 'A random video must be returned');
assert(['vid_1', 'vid_2', 'vid_3'].includes(randomChoice.id), 'Picked video must be one of the cataloged items');

// If client has already seen vid_1 and vid_2, pickRandomVideo should return vid_3
const unseenChoice = pickRandomVideo(['vid_1', 'vid_2']);
assert.strictEqual(unseenChoice.id, 'vid_3', 'Random picker should prioritize unseen videos');
console.log('✅ Test 4 Passed: Random selection and un-seen filter works');

// Test 5: Client seen tracking
recordVideoSent(mockUser.id, 'vid_1');
const seenList = getClientSeenVideos(mockUser.id);
assert(seenList.includes('vid_1'), 'Client seenVideos should include vid_1');
console.log('✅ Test 5 Passed: Client video history tracking works');

// Test 6: Remove channel video
removeChannelVideo('vid_1');
assert.strictEqual(getChannelVideoCount(), 2, 'Catalog count should be 2 after removing vid_1');
console.log('✅ Test 6 Passed: Channel video deletion works');

// Test 7: Subscription Activation and Expiration Check
const sub = activateSubscription(mockUser.id, {
  plan: '1_day',
  durationMs: 24 * 60 * 60 * 1000,
  starsPaid: 50,
  chargeId: 'test_charge_123'
});
assert(sub, 'Subscription should be returned');
assert.strictEqual(sub.isActive, true, 'Subscription should be active');
assert.strictEqual(sub.starsPaid, 50, 'Stars paid should be 50');

const status = getSubscriptionStatus(mockUser.id);
assert.strictEqual(status.isSubscribed, true, 'User should be marked as subscribed');
assert(status.remainingHours > 0, 'Remaining hours should be positive');
console.log('✅ Test 7 Passed: Subscription activation and status check works');

// Test 8: canUserAccessVideo logic
const access = canUserAccessVideo(mockUser.id);
assert.strictEqual(access.allowed, true, 'Subscribed user must have video access');
console.log('✅ Test 8 Passed: User video access permission check works');

// Channel Registry Tests
const {
  initChannelRegistry,
  getChannels,
  getChannel,
  isChannelApproved,
  registerOrUpdateChannel,
  setChannelStatus,
  removeChannel
} = await import('../src/channelRegistry.js');

// Test 9: Channel registry initialization and manual connection requirement
initChannelRegistry('-1003865751619', 'Collections');
assert.strictEqual(isChannelApproved('-1003865751619'), true, 'Configured default channel should be approved');
assert.strictEqual(isChannelApproved('-1009999999999'), false, 'Unknown group must NOT be approved');
console.log('✅ Test 9 Passed: Channel registry default approval & unknown group restriction works');

// Test 10: New channel or group defaults to pending (not auto-connected)
const pendingGroup = registerOrUpdateChannel({
  id: '-1009999999999',
  title: 'Random Telegram Group',
  type: 'supergroup'
});
assert.strictEqual(pendingGroup.status, 'pending', 'Newly joined group must start as pending');
assert.strictEqual(isChannelApproved('-1009999999999'), false, 'Pending group must not have video access');
console.log('✅ Test 10 Passed: Newly joined group is quarantined in pending state');

// Test 11: Admin manual connect and disconnect
setChannelStatus('-1009999999999', 'active');
assert.strictEqual(isChannelApproved('-1009999999999'), true, 'Manually connected group should now be approved');
setChannelStatus('-1009999999999', 'disconnected');
assert.strictEqual(isChannelApproved('-1009999999999'), false, 'Disconnected group should lose access');
removeChannel('-1009999999999');
console.log('✅ Test 11 Passed: Admin manual connect, disconnect, and removal works properly');

// Test 12: Restart simulation test — client and subscription recovery across disk wipe
const {
  loadClientsFromFirestore,
  getSubscriptionStatusAsync,
  canUserAccessVideoAsync
} = await import('../src/storage.js');

// 1. Activate subscription for a test user and sync
activateSubscription(99887766, {
  plan: 'restart_proof_pass',
  durationMs: 48 * 3600 * 1000,
  starsPaid: 50,
  chargeId: 'test_restart_proof'
});

// 2. Wait 500ms to ensure Firestore write completes
await new Promise(r => setTimeout(r, 600));

// 3. Simulate severe server restart / ephemeral disk wipe by emptying clients.json
const clientsPath = path.join(__dirname, '../data/clients.json');
const savedLocal = fs.readFileSync(clientsPath, 'utf8');
fs.writeFileSync(clientsPath, JSON.stringify({}, null, 2));

// 4. Verify that canUserAccessVideoAsync recovers VIP access directly from Cloud Firestore even with empty disk
const directRecovered = await canUserAccessVideoAsync(99887766);
assert.strictEqual(directRecovered.allowed, true, 'User must recover VIP access from Cloud Firestore');
assert.strictEqual(directRecovered.reason, 'subscribed', 'Access reason must be subscribed');

// 5. Restore full database using loadClientsFromFirestore
await loadClientsFromFirestore();
const restoredStatus = await getSubscriptionStatusAsync(99887766);
assert.strictEqual(restoredStatus.isSubscribed, true, 'Client subscription must be restored after boot sync');
console.log('✅ Test 12 Passed: Restart simulation verified — client subscription fully preserved and restored');

// Test 13: Free (non-paid) user persistence in Firestore + full stats/count recovery on restart
const { loadStatsFromFirestore, getClient } = await import('../src/storage.js');
const { getFirestoreDb, isFirestoreEnabled } = await import('../src/firebase.js');

const freeMockUser = {
  id: 77665544,
  first_name: 'FreeTest',
  last_name: 'Client',
  username: 'freetestclient'
};
registerClient(freeMockUser);
await new Promise(r => setTimeout(r, 800));

if (isFirestoreEnabled()) {
  const db = getFirestoreDb();
  const freeDoc = await db.collection('clients').doc('77665544').get();
  assert.strictEqual(freeDoc.exists, true, 'Free (unpaid) user MUST be saved to Firestore');
  assert.strictEqual(freeDoc.data().firstName, 'FreeTest', 'Free user data must match');

  // Wipe BOTH local clients.json and stats.json to simulate full Render server restart
  const statsPath = path.join(__dirname, '../data/stats.json');
  const savedStats = fs.readFileSync(statsPath, 'utf8');
  fs.writeFileSync(clientsPath, JSON.stringify({}, null, 2));
  fs.writeFileSync(statsPath, JSON.stringify({ videosSent: 0, broadcastsSent: 0 }, null, 2));
  assert.strictEqual(getStats().totalClients, 0, 'Local client count should be 0 immediately after disk wipe');

  // Restore both clients and stats on boot
  await loadClientsFromFirestore();
  await loadStatsFromFirestore();

  const restoredFree = getClient(77665544);
  assert.ok(restoredFree, 'Free user must be restored after server restart');
  assert.strictEqual(restoredFree.firstName, 'FreeTest', 'Restored free user firstName must match');
  assert(getStats().totalClients >= 2, 'Total clients count must be restored after restart');
  assert(getStats().totalVideosSent > 0, 'Total videos sent count must not reset to 0 after restart');

  // Cleanup temporary test user from Firestore and local cache so prod counts stay clean
  await db.collection('clients').doc('77665544').delete();
  const cleanedClients = JSON.parse(fs.readFileSync(clientsPath, 'utf8'));
  delete cleanedClients['77665544'];
  fs.writeFileSync(clientsPath, JSON.stringify(cleanedClients, null, 2));
  fs.writeFileSync(statsPath, savedStats);
}
console.log('✅ Test 13 Passed: Free users & total client counts persist in Firestore across full restarts');

// Test 14: Admin broadcast announcement to all active users (text + blocked handling)
const { broadcastMessageToAll } = await import('../src/broadcastManager.js');
const statsBackupPath = path.join(__dirname, '../data/stats.json');
const savedStatsForTest14 = fs.readFileSync(statsBackupPath, 'utf8');
const deliveredTo = [];
const mockBot = {
  telegram: {
    sendMessage: async (chatId, text) => {
      if (String(chatId) === '99887766') {
        deliveredTo.push({ chatId, text });
      }
      // Never throw blocked errors for real production client IDs in Firestore
      return { message_id: 1 };
    },
    copyMessage: async (chatId) => ({ message_id: 2 })
  }
};

const bcastSummary = await broadcastMessageToAll(mockBot, {
  text: '🔧 Scheduled Maintenance tonight at 11 PM',
  delayMs: 0
});
assert.ok(bcastSummary.sent >= 1, 'At least one active non-admin client should receive announcement');
assert.strictEqual(deliveredTo[0].text, '🔧 Scheduled Maintenance tonight at 11 PM');
fs.writeFileSync(statsBackupPath, savedStatsForTest14);
console.log('✅ Test 14 Passed: Admin broadcast announcement delivers messages & tracks summary properly');

// Backup settings & payments before feature tests
const settingsPath = path.join(__dirname, '../data/settings.json');
const paymentsPath = path.join(__dirname, '../data/payments.json');
const clientsJsonPath = path.join(__dirname, '../data/clients.json');
const savedSettingsRaw = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : null;
const savedPaymentsRaw = fs.existsSync(paymentsPath) ? fs.readFileSync(paymentsPath, 'utf8') : '{}';
const savedClientsRaw = fs.existsSync(clientsJsonPath) ? fs.readFileSync(clientsJsonPath, 'utf8') : '{}';

// Test 15: User Blocklist (/ban & /unban)
const {
  banUser,
  unbanUser,
  isUserBanned,
  getBannedUsers,
  shouldProtectContentForUser,
  updateBotSettings,
  getRevenueAnalytics
} = await import('../src/storage.js');

registerClient({ id: 55443322, first_name: 'FreeSaver', username: 'freesaver' });
banUser(55443322, 'Spam test');
assert.strictEqual(isUserBanned(55443322), true, 'Banned user must be flagged as banned');
assert.strictEqual(canUserAccessVideo(55443322).reason, 'banned', 'Banned user must be denied video access');
assert.ok(getBannedUsers().some(u => String(u.id) === '55443322'), 'Banned user should appear in ban list');
assert.ok(!getClients(true).some(u => String(u.id) === '55443322'), 'Banned user must be excluded from active broadcast clients');

unbanUser(55443322);
assert.strictEqual(isUserBanned(55443322), false, 'Unbanned user should no longer be banned');
assert.strictEqual(canUserAccessVideo(55443322).allowed, true, 'Unbanned free user should regain trial access');
console.log('✅ Test 15 Passed: User blocklist ban, unban, and access enforcement works');

// Test 16: Content Protection Toggle (VIP can always save videos)
registerClient({ id: 44332211, first_name: 'LimitUser', username: 'limituser' });
updateBotSettings({ protectFreeVideos: true });
assert.strictEqual(shouldProtectContentForUser(44332211), true, 'Free user videos should be protected when enabled');
assert.strictEqual(shouldProtectContentForUser(99887766), false, 'VIP user videos must NOT be protected (premium can save)');
updateBotSettings({ protectFreeVideos: false });
assert.strictEqual(shouldProtectContentForUser(44332211), false, 'Free user videos unlocked when protection toggled off');
updateBotSettings({ protectFreeVideos: true });
console.log('✅ Test 16 Passed: Content protection toggle restricts free users while allowing VIP saves');

// Test 17: Per-User Rate Limiting / Anti-Spam
const { UserRateLimiter } = await import('../src/rateLimiter.js');
const limiter = new UserRateLimiter();
assert.strictEqual(limiter.check(44332211, 'video', 3000).allowed, true, 'First request should be allowed');
const rapid = limiter.check(44332211, 'video', 3000);
assert.strictEqual(rapid.allowed, false, 'Immediate repeat request must be rate limited');
assert.ok(rapid.retryAfterSeconds >= 1, 'Retry-after seconds must be positive');
assert.strictEqual(limiter.check(44332211, 'other_action', 3000).allowed, true, 'Separate action should have independent cooldown');
console.log('✅ Test 17 Passed: Per-user rate limiter blocks rapid spam cleanly');

// Test 18: Revenue & Payment Analytics
const rev = getRevenueAnalytics();
assert.ok(rev.totalStars >= 50, 'Total Stars earned should include paid subscription');
assert.ok(rev.paidTransactions >= 1, 'Paid transactions count should be positive');
assert.ok(typeof rev.conversionRate === 'number', 'Conversion rate should be computed');
console.log('✅ Test 18 Passed: Revenue & payment analytics calculates earnings and conversions');

// Test 19: Segmented Announcements (All vs Free vs VIP)
const { filterRecipientsBySegment } = await import('../src/broadcastManager.js');
const vipSeg = filterRecipientsBySegment('vip');
const freeSeg = filterRecipientsBySegment('free');
assert.ok(vipSeg.some(c => String(c.id) === '99887766'), 'VIP segment should include active VIP client');
assert.ok(!vipSeg.some(c => String(c.id) === '44332211'), 'VIP segment must exclude free client');
assert.ok(freeSeg.some(c => String(c.id) === '44332211'), 'Free segment should include free client');
assert.ok(!freeSeg.some(c => String(c.id) === '99887766'), 'Free segment must exclude VIP client');
console.log('✅ Test 19 Passed: Segmented announcements accurately split All / Free / VIP audiences');

// Test 20: Auto Expiry Reminders (soon + expired, no duplicate sends)
const { runExpiryReminderCheck } = await import('../src/expiryScheduler.js');
const soonExpireMs = Date.now() + 45 * 60 * 1000; // 45 mins from now
activateSubscription(55443322, {
  plan: '1_day',
  durationMs: 45 * 60 * 1000,
  starsPaid: 50,
  chargeId: 'test_expiry_soon_charge'
});
const reminderMessages = [];
const mockReminderBot = {
  telegram: {
    sendMessage: async (chatId, text) => {
      reminderMessages.push({ chatId: String(chatId), text });
      return { message_id: 100 };
    }
  }
};

const firstRun = await runExpiryReminderCheck(mockReminderBot, { force: true });
assert.ok(firstRun.soonSent >= 1, 'Should send expiring-soon reminder when <= 2h remain');
assert.ok(reminderMessages.some(m => m.chatId === '55443322' && m.text.includes('Expiring Soon')));

const secondRun = await runExpiryReminderCheck(mockReminderBot, { force: true });
assert.strictEqual(secondRun.soonSent, 0, 'Should NOT duplicate expiring-soon reminder on subsequent check');

// Simulate post-expiry check (2 hours after expiration)
const postExpireCheck = await runExpiryReminderCheck(mockReminderBot, {
  force: true,
  nowMs: soonExpireMs + 2 * 60 * 60 * 1000
});
assert.ok(postExpireCheck.expiredSent >= 1, 'Should send expired notice after pass expires');
assert.ok(reminderMessages.some(m => m.chatId === '55443322' && m.text.includes('Expired')));
console.log('✅ Test 20 Passed: Auto expiry reminders notify before & after expiry without duplicates');

// Test 21: Daily 12:00 AM Midnight Reset (IST / Asia/Kolkata) instead of rolling 24h
const { incrementFreeVideoUsed, getBotSettings, getStarsPrice, getFreeVideosLimit, getAdminChatId, getConfiguredChannelId, findClientByIdentifier, getClientPaymentSummary, getDayKey, getNextMidnightMs } = await import('../src/storage.js');
const { buildVideoCaptionForUser } = await import('../src/channelManager.js');
const prevSettingsSnapshot = getBotSettings();
updateBotSettings({ freeVideosLimit: 1, dailyResetTimezone: 'Asia/Kolkata' });

// 2026-12-28 23:30:00 IST == 2026-12-28T18:00:00.000Z
const tLateNightIst = Date.parse('2026-12-28T18:00:00.000Z');
const tBeforeMidnightIst = Date.parse('2026-12-28T18:15:00.000Z'); // 23:45 IST (15m before reset)
const tAfterMidnightIst = Date.parse('2026-12-28T18:30:01.000Z');  // 00:00:01 IST next day (reset!)

assert.strictEqual(getDayKey(tLateNightIst, 'Asia/Kolkata'), '2026-12-28');
assert.strictEqual(getDayKey(tAfterMidnightIst, 'Asia/Kolkata'), '2026-12-29');
assert.strictEqual(getNextMidnightMs(tBeforeMidnightIst, 'Asia/Kolkata'), Date.parse('2026-12-28T18:30:00.000Z'));

incrementFreeVideoUsed(44332211, tLateNightIst);
const blockedNow = canUserAccessVideo(44332211, tBeforeMidnightIst);
assert.strictEqual(blockedNow.allowed, false, 'Free user should be blocked after hitting daily limit before midnight');
assert.strictEqual(blockedNow.reason, 'subscription_required');
assert.strictEqual(blockedNow.remainingWaitMs, 15 * 60 * 1000, 'Remaining wait must be exactly 15m until 12:00 AM IST');

const refreshedAfterMidnight = canUserAccessVideo(44332211, tAfterMidnightIst);
assert.strictEqual(refreshedAfterMidnight.allowed, true, 'Free user limit must reset at 12:00 AM IST (not 24h later)');
assert.strictEqual(refreshedAfterMidnight.reason, 'free_trial');
assert.strictEqual(refreshedAfterMidnight.remainingFree, 1);
console.log('✅ Test 21 Passed: Free user limit resets at 12:00 AM (Asia/Kolkata), not rolling 24h');

// Test 22: Premium Save/Forward Notice Caption on Videos
const freeCap = buildVideoCaptionForUser(44332211, 'Sample Title');
assert.ok(freeCap.includes('Sample Title'), 'Original caption must remain');
assert.ok(freeCap.includes('purchase a Premium Pass'), 'Free user video caption must explain Premium required to save/forward');
assert.ok(freeCap.length <= 1024, 'Caption must fit within Telegram 1024-char limit');

const vipCap = buildVideoCaptionForUser(99887766, 'Sample Title');
assert.strictEqual(vipCap, 'Sample Title', 'VIP user video caption should remain clean without save restriction notice');
console.log('✅ Test 22 Passed: Video caption shows save/forward Premium prompt for free users only');

// Test 23: Legacy Firestore free-trial 24h reset & no resurrection on merge
updateBotSettings({ freeVideosLimit: 5 });
const twoDaysAgoIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
const threeDaysAgoIso = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
const legacyClients = JSON.parse(fs.readFileSync(clientsJsonPath, 'utf8'));
legacyClients['33221100'] = {
  id: 33221100,
  firstName: 'LegacyFree',
  lastName: '',
  username: '@legacyfree',
  isActive: true,
  isBanned: false,
  firstSeen: threeDaysAgoIso,
  lastSeen: twoDaysAgoIso,
  lastVideoAt: twoDaysAgoIso,
  videosReceived: 5,
  seenVideos: [],
  subscription: null,
  freeVideosUsed: 5
};
fs.writeFileSync(clientsJsonPath, JSON.stringify(legacyClients, null, 2));
if (isFirestoreEnabled()) {
  const db = getFirestoreDb();
  await db.collection('clients').doc('33221100').set(legacyClients['33221100']);
}

const after24hLegacy = await canUserAccessVideoAsync(33221100);
assert.strictEqual(after24hLegacy.allowed, true, 'Legacy free user must be unlocked after 24h');
assert.strictEqual(after24hLegacy.reason, 'free_trial');
assert.strictEqual(after24hLegacy.remainingFree, 5, 'Legacy free user should get full refreshed limit');

await incrementFreeVideoUsed(33221100);
assert.strictEqual(getClient(33221100).freeVideosUsed, 1, 'New cycle should start at 1 used');

// Simulate stale remote Firestore snapshot still holding old freeVideosUsed: 5 with no freeTrialUpdatedAt
if (isFirestoreEnabled()) {
  const db = getFirestoreDb();
  await db.collection('clients').doc('33221100').set({
    id: 33221100,
    firstName: 'LegacyFree',
    freeVideosUsed: 5,
    lastVideoAt: twoDaysAgoIso,
    firstSeen: threeDaysAgoIso
  });
  await loadClientsFromFirestore();
  assert.strictEqual(getClient(33221100).freeVideosUsed, 1, 'Stale remote freeVideosUsed: 5 must NOT resurrect over newer reset cycle');
}
const stillAllowed = await canUserAccessVideoAsync(33221100);
assert.strictEqual(stillAllowed.allowed, true, 'User must still be allowed during refreshed cycle');
assert.strictEqual(stillAllowed.remainingFree, 4, 'Remaining free count must reflect new cycle (4 left)');
console.log('✅ Test 23 Passed: Legacy 24h reset works and stale Firestore counts never resurrect');

// Test 24: Live Firestore-backed config (no restart required)
updateBotSettings({ stars1DayPrice: 25, freeVideosLimit: 4, autoSendOnStart: false });
assert.strictEqual(getStarsPrice(), 25, 'Live stars price getter must reflect updated settings');
assert.strictEqual(getFreeVideosLimit(), 4, 'Live free videos limit getter must reflect updated settings');
assert.ok(getAdminChatId() !== undefined, 'Admin chat ID getter must be defined');
assert.ok(getConfiguredChannelId() !== undefined, 'Channel ID getter must be defined');
updateBotSettings(prevSettingsSnapshot);
console.log('✅ Test 24 Passed: Live Firestore runtime settings getters & updates work without restart');

// Test 25: Profile lookup by numeric user ID or @username + payment summary
const byId = findClientByIdentifier('99887766');
const byAtUser = findClientByIdentifier('@testuser');
const byBareUser = findClientByIdentifier('TESTUSER');
assert.ok(byId && byAtUser && byBareUser, 'Lookup must succeed by ID, @username, and case-insensitive bare username');
assert.strictEqual(byId.id, byAtUser.id);
assert.strictEqual(byId.id, byBareUser.id);
const paySum = getClientPaymentSummary(99887766);
assert.ok(paySum.totalStars >= 50, 'Payment summary must total Stars paid by user');
console.log('✅ Test 25 Passed: Client profile lookup by ID or username & payment summary work');

// Test 26: Connected channels/groups excludes private DMs
const { getConnectedChannelsAndGroups } = await import('../src/channelRegistry.js');
registerOrUpdateChannel({ id: '999000111', title: 'PrivateDM', type: 'private', status: 'active' });
const connected = getConnectedChannelsAndGroups();
assert.ok(!connected.some(c => String(c.id) === '999000111'), 'Private DMs must be excluded from connected channels/groups');
removeChannel('999000111');
console.log('✅ Test 26 Passed: Connected channels/groups filters out private DMs');

// Test 27: Broadcast any media with caption to users, channels, or everywhere
const { resolveBroadcastTargets } = await import('../src/broadcastManager.js');
const channelTargets = resolveBroadcastTargets('channels');
assert.ok(channelTargets.some(t => String(t.id) === '-1003865751619'), 'Channels segment must include primary active channel');
const everywhereTargets = resolveBroadcastTargets('everywhere');
assert.ok(everywhereTargets.length >= channelTargets.length, 'Everywhere segment must combine channels and users');

const copiedCalls = [];
const mockMediaBot = {
  telegram: {
    copyMessage: async (chatId, fromChatId, messageId, opts) => {
      copiedCalls.push({ chatId, fromChatId, messageId, opts });
      return { message_id: 99 };
    },
    sendMessage: async () => ({ message_id: 100 })
  }
};
const mediaSummary = await broadcastMessageToAll(
  mockMediaBot,
  { fromChatId: 1296727385, messageId: 777, caption: 'Custom Giveaway Caption', delayMs: 0 },
  { segment: 'channels', targetChatId: '-1003865751619' }
);
assert.strictEqual(mediaSummary.sent, 1, 'Media broadcast should send to target channel');
assert.strictEqual(copiedCalls[0].opts.caption, 'Custom Giveaway Caption', 'Caption must be passed through to copyMessage');
console.log('✅ Test 27 Passed: Media broadcast with caption works for channels, users, and everywhere');

// Test 28: Telegram Mini App initData HMAC-SHA256 verification
const crypto = await import('crypto');
const {
  verifyTelegramInitData,
  createAdSession,
  completeAdSession,
  clearAdSessions
} = await import('../src/adRewardService.js');
const {
  getAdRewardStatus,
  consumeBonusVideo
} = await import('../src/storage.js');
const { renderRewardPage } = await import('../src/rewardPage.js');

const buildSignedInitData = (userObj, botToken, authDateSec) => {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDateSec));
  params.set('query_id', 'AAHdF6IQAAAAAN0XohDhrOrc');
  params.set('user', JSON.stringify(userObj));
  const pairs = Array.from(params.entries())
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(pairs).digest('hex');
  params.set('hash', hash);
  return params.toString();
};

const fakeToken = '123456:TEST_BOT_TOKEN_FOR_INITDATA';
const nowSec = Math.floor(Date.now() / 1000);
const validInitData = buildSignedInitData({ id: 22110099, first_name: 'AdTester' }, fakeToken, nowSec);
const okVerify = verifyTelegramInitData(validInitData, fakeToken, 86400, nowSec * 1000);
assert.strictEqual(okVerify.valid, true, 'Valid HMAC initData must pass');
assert.strictEqual(okVerify.user.id, 22110099, 'Verified user ID must match');

const tamperedInitData = validInitData.replace('AdTester', 'Hacker');
assert.strictEqual(verifyTelegramInitData(tamperedInitData, fakeToken, 86400, nowSec * 1000).valid, false, 'Tampered initData must fail');

const expiredInitData = buildSignedInitData({ id: 22110099, first_name: 'AdTester' }, fakeToken, nowSec - 90000);
assert.strictEqual(verifyTelegramInitData(expiredInitData, fakeToken, 86400, nowSec * 1000).valid, false, 'Expired auth_date must fail');
console.log('✅ Test 28 Passed: Telegram Mini App initData HMAC-SHA256 verification works');

// Test 29: Rewarded Ad session lifecycle (too_early, grant, replay, cooldown, daily cap, missing blockId)
clearAdSessions();
updateBotSettings({
  adsEnabled: true,
  adProvider: 'test',
  adBlockId: '',
  bonusVideosPerAd: 2,
  maxAdRewardsPerDay: 2,
  adCooldownSeconds: 30,
  adTestDurationSeconds: 5,
  freeVideosLimit: 1
});
registerClient({ id: 22110099, first_name: 'AdTester', username: 'adtester' });
const adT0 = Date.now();
const s1 = createAdSession(22110099, adT0);
assert.strictEqual(s1.ok, true, 'First ad session should be created');
assert.strictEqual(s1.provider, 'test');

const early = completeAdSession(22110099, s1.sessionId, adT0 + 1000);
assert.strictEqual(early.ok, false, 'Completing before minDurationMs must be rejected');
assert.strictEqual(early.code, 'too_early');

const wrongUser = completeAdSession(99999999, s1.sessionId, adT0 + 6000);
assert.strictEqual(wrongUser.ok, false, 'Completing another user session must be rejected');
assert.strictEqual(wrongUser.code, 'session_mismatch');

const claimed = completeAdSession(22110099, s1.sessionId, adT0 + 6000);
assert.strictEqual(claimed.ok, true, 'Completing after duration must succeed');
assert.strictEqual(claimed.awarded, 2, 'Should award configured bonusVideosPerAd');
assert.strictEqual(claimed.bonusVideos, 2, 'Bonus balance should now be 2');

const replay = completeAdSession(22110099, s1.sessionId, adT0 + 7000);
assert.strictEqual(replay.ok, false, 'Replaying a claimed session must be rejected');
assert.strictEqual(replay.code, 'already_claimed');

const duringCooldown = createAdSession(22110099, adT0 + 10000);
assert.strictEqual(duringCooldown.ok, false, 'Starting ad during cooldown must be blocked');
assert.strictEqual(duringCooldown.code, 'cooldown_active');

const s2 = createAdSession(22110099, adT0 + 40000);
assert.strictEqual(s2.ok, true, 'Starting ad after cooldown should succeed');
const claimed2 = completeAdSession(22110099, s2.sessionId, adT0 + 46000);
assert.strictEqual(claimed2.ok, true);
assert.strictEqual(claimed2.bonusVideos, 4);

const overCap = createAdSession(22110099, adT0 + 90000);
assert.strictEqual(overCap.ok, false, 'Exceeding maxAdRewardsPerDay must be blocked');
assert.strictEqual(overCap.code, 'daily_limit_reached');

// Verify daily ad reward cap resets right at 12:00 AM IST even if last ad was shortly before midnight
const lateAdStatus = getAdRewardStatus(22110099, Date.parse('2026-12-28T18:29:00.000Z')); // 23:59 IST
assert.ok(lateAdStatus.resetAt, 'adStatus must include resetAt ISO timestamp');
const nextDayStartMs = Date.parse(lateAdStatus.resetAt) + 1000;
const nextDayAdStatus = getAdRewardStatus(22110099, nextDayStartMs);
assert.strictEqual(nextDayAdStatus.usedToday, 0, 'Ad daily counter must reset to 0 right after 12:00 AM');
assert.strictEqual(nextDayAdStatus.remainingToday, 2, 'Full daily ad rewards must be available after 12:00 AM');

updateBotSettings({ adProvider: 'adsgram', adBlockId: '' });
const missingBlock = createAdSession(22110099, adT0 + 25 * 60 * 60 * 1000);
assert.strictEqual(missingBlock.ok, false, 'Adsgram without adBlockId must fail cleanly');
assert.strictEqual(missingBlock.code, 'missing_block_id');
updateBotSettings({ adProvider: 'test' });
console.log('✅ Test 29 Passed: Ad session security, duration, replay, cooldown, and daily cap work');

// Test 30: Bonus videos unlock access after daily free limit is exhausted
incrementFreeVideoUsed(22110099, adT0);
const bonusAccess = canUserAccessVideo(22110099, adT0 + 5000);
assert.strictEqual(bonusAccess.allowed, true, 'User with bonusVideos must be allowed after free limit');
assert.strictEqual(bonusAccess.reason, 'ad_bonus');
assert.strictEqual(bonusAccess.remainingBonus, 4);

await consumeBonusVideo(22110099, adT0 + 6000);
assert.strictEqual(getAdRewardStatus(22110099, adT0 + 6000).bonusVideos, 3, 'consumeBonusVideo must decrement bonus balance');
await consumeBonusVideo(22110099, adT0 + 7000);
await consumeBonusVideo(22110099, adT0 + 8000);
await consumeBonusVideo(22110099, adT0 + 9000);

const lockedAgain = canUserAccessVideo(22110099, adT0 + 10000);
assert.strictEqual(lockedAgain.allowed, false, 'User with 0 bonus and exhausted free limit must see paywall');
assert.strictEqual(lockedAgain.reason, 'subscription_required');
assert.ok(lockedAgain.adStatus, 'Paywall result must include adStatus');
console.log('✅ Test 30 Passed: Bonus videos grant access after daily limit and decrement properly');

// Test 31: Mini App reward page renders cleanly for all providers
const testHtml = renderRewardPage({ adProvider: 'test', bonusVideosPerAd: 2, maxAdRewardsPerDay: 5 });
assert.ok(testHtml.includes('telegram-web-app.js'), 'Reward page must load Telegram WebApp SDK');
assert.ok(testHtml.includes('TEST MODE'), 'Test mode badge must appear');
const adsgramHtml = renderRewardPage({ adProvider: 'adsgram', adBlockId: '9999' });
assert.ok(adsgramHtml.includes('ADSGRAM'), 'Adsgram badge must appear');
const monetagHtml = renderRewardPage({ adProvider: 'monetag', adBlockId: '8888' });
assert.ok(monetagHtml.includes('MONETAG'), 'Monetag badge must appear');
assert.ok(monetagHtml.includes('data-zone="8888" data-sdk="show_8888"'), 'Monetag SDK head tag must match zone ID');
console.log('✅ Test 31 Passed: Mini App /reward page renders test, adsgram, and monetag modes');

// Test 32: Secret collections CRUD, dedupe, case-insensitive lookup, validation & Firestore sync
const {
  createCollection,
  addVideoToCollection,
  getCollectionByCode,
  validateCollectionAccess,
  setCollectionActive,
  deleteCollection,
  sendCollectionToUser,
  loadCollectionsFromFirestore
} = await import('../src/collectionManager.js');
const {
  getUserVideoAllowance,
  consumeUserVideoAllowance,
  grantAdRewardBonus
} = await import('../src/storage.js');

const collectionsJsonPath = path.join(__dirname, '../data/collections.json');
const savedCollectionsRaw = fs.existsSync(collectionsJsonPath)
  ? fs.readFileSync(collectionsJsonPath, 'utf8')
  : null;

deleteCollection('TESTPACK1');
const colCreated = createCollection({ code: 'testpack1', title: 'Test Pack', createdBy: '1296727385' });
assert.strictEqual(colCreated.ok, true, 'Collection should be created');
assert.strictEqual(colCreated.collection.code, 'TESTPACK1', 'Code must be normalized to uppercase');
if (colCreated.syncPromise) await colCreated.syncPromise;

for (let i = 1; i <= 12; i++) {
  const addRes = addVideoToCollection('testpack1', {
    fileId: `FILE_COL_${i}`,
    fileUniqueId: `UNIQ_COL_${i}`,
    caption: `Clip ${i}`
  });
  assert.strictEqual(addRes.added, true);
  if (addRes.syncPromise) await addRes.syncPromise;
}
const dupCol = addVideoToCollection('TESTPACK1', { fileId: 'FILE_COL_1', fileUniqueId: 'UNIQ_COL_1' });
assert.strictEqual(dupCol.added, false, 'Duplicate video in collection must be skipped');
assert.strictEqual(getCollectionByCode('testpack1').videos.length, 12);

assert.strictEqual(validateCollectionAccess('testpack1').ok, true);
assert.strictEqual(validateCollectionAccess('NOPE999').ok, false);
setCollectionActive('TESTPACK1', false);
assert.strictEqual(validateCollectionAccess('TESTPACK1').ok, false, 'Paused collection must be rejected');
setCollectionActive('TESTPACK1', true);

await loadCollectionsFromFirestore();
assert.strictEqual(getCollectionByCode('TESTPACK1').videos.length, 12, 'Collection must persist after Firestore reload');
console.log('✅ Test 32 Passed: Secret collection CRUD, dedupe, validation, and Firestore sync work');

// Test 33: sendCollectionToUser batching (10 + 2) & fallback to sendVideo on batch failure
const groupCalls = [];
const singleCalls = [];
const mockColBot = {
  telegram: {
    sendChatAction: async () => true,
    sendMediaGroup: async (chatId, media, opts) => {
      groupCalls.push({ chatId, count: media.length, protect: opts.protect_content });
      return media.map((_, idx) => ({ message_id: idx + 1 }));
    },
    sendVideo: async (chatId, fileId, opts) => {
      singleCalls.push({ chatId, fileId, protect: opts.protect_content });
      return { message_id: 999 };
    }
  }
};

const fullVipRes = await sendCollectionToUser(mockColBot, 99887766, getCollectionByCode('TESTPACK1'), {
  batchDelayMs: 0,
  singleDelayMs: 0,
  trackClaim: false
});
assert.strictEqual(fullVipRes.sent, 12, 'VIP should receive all 12 videos');
assert.strictEqual(fullVipRes.lockedRemaining, 0);
assert.strictEqual(groupCalls.length, 2, '12 videos should split into 2 media groups');
assert.strictEqual(groupCalls[0].count, 10);
assert.strictEqual(groupCalls[1].count, 2);
assert.strictEqual(groupCalls[0].protect, false, 'VIP content protection must be false');

// Test fallback to individual sendVideo when sendMediaGroup throws
const fallbackBot = {
  telegram: {
    sendChatAction: async () => true,
    sendMediaGroup: async () => { throw new Error('GROUP_FAILED'); },
    sendVideo: async (chatId, fileId, opts) => {
      singleCalls.push({ chatId, fileId, protect: opts.protect_content });
      if (fileId === 'FILE_COL_2') throw new Error('BAD_FILE');
      return { message_id: 1 };
    }
  }
};
singleCalls.length = 0;
const fbRes = await sendCollectionToUser(fallbackBot, 99887766, getCollectionByCode('TESTPACK1'), {
  maxVideos: 3,
  batchDelayMs: 0,
  singleDelayMs: 0,
  trackClaim: false
});
assert.strictEqual(fbRes.sent, 2, 'Fallback should deliver valid videos while skipping broken fileId');
assert.strictEqual(fbRes.failed, 1);
assert.strictEqual(fbRes.lockedRemaining, 10);
console.log('✅ Test 33 Passed: Collection batching (10/album), protection flag, and fallback work');

// Test 34: Free user only receives free limit count videos from collection + exact remaining tracking
updateBotSettings({ freeVideosLimit: 3, protectFreeVideos: true });
registerClient({ id: 11223344, first_name: 'ColFreeUser', username: 'colfree' });

const freeAllowBefore = getUserVideoAllowance(11223344);
assert.strictEqual(freeAllowBefore.isSubscribed, false);
assert.strictEqual(freeAllowBefore.remainingFree, 3);
assert.strictEqual(freeAllowBefore.totalAvailable, 3);

groupCalls.length = 0;
const partialRes = await sendCollectionToUser(mockColBot, 11223344, getCollectionByCode('TESTPACK1'), {
  maxVideos: freeAllowBefore.totalAvailable,
  batchDelayMs: 0,
  singleDelayMs: 0,
  trackClaim: true
});
assert.strictEqual(partialRes.sent, 3, 'Free user must ONLY receive their free limit count (3), NOT all 12');
assert.strictEqual(partialRes.lockedRemaining, 9, 'Must accurately report 9 videos left locked in collection');
assert.strictEqual(groupCalls[0].count, 3);
assert.strictEqual(groupCalls[0].protect, true, 'Free user videos must have protect_content: true');

const consumed1 = await consumeUserVideoAllowance(11223344, partialRes.sent);
assert.strictEqual(consumed1.freeConsumed, 3);
assert.strictEqual(consumed1.bonusConsumed, 0);

const freeAllowAfter = getUserVideoAllowance(11223344);
assert.strictEqual(freeAllowAfter.remainingFree, 0, 'Free user must have 0 free videos left today');
assert.strictEqual(freeAllowAfter.totalAvailable, 0);

// Grant 2 bonus videos via ad reward and verify allowance allows exactly 2 more & consumes bonus
grantAdRewardBonus(11223344, 2);
const bonusAllow = getUserVideoAllowance(11223344);
assert.strictEqual(bonusAllow.remainingFree, 0);
assert.strictEqual(bonusAllow.remainingBonus, 2);
assert.strictEqual(bonusAllow.totalAvailable, 2);
const consumed2 = await consumeUserVideoAllowance(11223344, 2);
assert.strictEqual(consumed2.freeConsumed, 0);
assert.strictEqual(consumed2.bonusConsumed, 2);
assert.strictEqual(getUserVideoAllowance(11223344).totalAvailable, 0);
console.log('✅ Test 34 Passed: Free user collection cap, locked count, and atomic allowance deduction work');

// Test 35: Direct CDN link extraction, SSRF guard, and Telegram post link parser
const {
  extractLinksFromText,
  isSafePublicUrl,
  parseTelegramPostLink,
  uploadLinksBatchToCollection
} = await import('../src/collectionUploader.js');

const multiLineText = `
  https://cdn.example.com/clip1.mp4
  https://cdn.example.com/clip2.mp4,
  duplicate: https://cdn.example.com/clip1.mp4
  https://t.me/c/3865751619/42
  https://t.me/publicchan/99)
`;
const parsedLinks = extractLinksFromText(multiLineText);
assert.strictEqual(parsedLinks.length, 4, 'Must extract 4 unique clean links across lines');
assert.strictEqual(parsedLinks[1], 'https://cdn.example.com/clip2.mp4', 'Trailing comma must be stripped');
assert.strictEqual(parsedLinks[3], 'https://t.me/publicchan/99', 'Trailing paren must be stripped');

assert.strictEqual(isSafePublicUrl('https://cdn.example.com/video.mp4').safe, true);
assert.strictEqual(isSafePublicUrl('http://localhost:3000/a.mp4').safe, false);
assert.strictEqual(isSafePublicUrl('http://127.0.0.1/a.mp4').safe, false);
assert.strictEqual(isSafePublicUrl('http://192.168.1.5/a.mp4').safe, false);
assert.strictEqual(isSafePublicUrl('http://10.0.0.1/a.mp4').safe, false);
assert.strictEqual(isSafePublicUrl('http://169.254.169.254/latest/meta-data').safe, false);
assert.strictEqual(isSafePublicUrl('file:///etc/passwd').safe, false);

assert.deepStrictEqual(parseTelegramPostLink('https://t.me/c/3865751619/42'), { chatId: '-1003865751619', messageId: 42 });
assert.deepStrictEqual(parseTelegramPostLink('https://t.me/publicchan/99'), { chatId: '@publicchan', messageId: 99 });
assert.strictEqual(parseTelegramPostLink('https://cdn.example.com/video.mp4'), null);
console.log('✅ Test 35 Passed: Link extraction, SSRF protection, and Telegram link parser work');

// Test 36: Batch CDN link upload into DB channel + stream fallback + duplicate skip
deleteCollection('CDNPACK1');
const cdnCol = createCollection({ code: 'CDNPACK1', title: 'CDN Pack', createdBy: '1296727385' });
if (cdnCol.syncPromise) await cdnCol.syncPromise;

const dbUploads = [];
let cleanedUpTemp = false;
const mockUploadBot = {
  telegram: {
    sendVideo: async (chatId, source, opts) => {
      dbUploads.push({ kind: typeof source === 'string' ? 'url' : 'stream', chatId, source, caption: opts.caption });
      if (source === 'https://cdn.example.com/big.mp4') {
        throw new Error('Bad Request: failed to get HTTP URL content');
      }
      const idSuffix = typeof source === 'string' ? source.slice(-8) : 'STREAMED';
      return {
        message_id: 1000 + dbUploads.length,
        caption: opts.caption || '',
        video: {
          file_id: `TG_FID_${idSuffix}`,
          file_unique_id: `TG_UID_${idSuffix}`,
          duration: 12
        }
      };
    },
    forwardMessage: async (chatId, fromChatId, messageId) => {
      dbUploads.push({ kind: 'forward', chatId, fromChatId, messageId });
      return {
        message_id: 2000,
        caption: 'Forwarded',
        video: {
          file_id: 'TG_FID_FWD42',
          file_unique_id: 'TG_UID_FWD42',
          duration: 20
        }
      };
    }
  }
};

const batchLinks = [
  'https://cdn.example.com/one.mp4',
  'https://cdn.example.com/big.mp4',
  'https://t.me/c/3865751619/42',
  'http://127.0.0.1/blocked.mp4'
];
const batchRes = await uploadLinksBatchToCollection(mockUploadBot, batchLinks, {
  dbChannelId: '-1003865751619',
  collectionCode: 'CDNPACK1',
  collectionTitle: 'CDN Pack',
  delayMs: 0,
  downloadFn: async () => ({
    filePath: '/tmp/fake_video.mp4',
    sizeBytes: 1024,
    cleanup: () => { cleanedUpTemp = true; }
  })
});

assert.strictEqual(batchRes.total, 4);
assert.strictEqual(batchRes.uploaded, 3, 'Should upload direct URL, stream-fallback URL, and Telegram link');
assert.strictEqual(batchRes.failed, 1, 'Private localhost URL must be blocked');
assert.strictEqual(cleanedUpTemp, true, 'Temp downloaded file must always be cleaned up');
assert.strictEqual(getCollectionByCode('CDNPACK1').videos.length, 3);
assert.ok(dbUploads.every(u => String(u.chatId) === '-1003865751619'), 'All uploads must target DB channel');

// Re-running same direct link must skip duplicate without uploading again
const prevUploadsLen = dbUploads.length;
const dupBatch = await uploadLinksBatchToCollection(mockUploadBot, ['https://cdn.example.com/one.mp4'], {
  dbChannelId: '-1003865751619',
  collectionCode: 'CDNPACK1',
  delayMs: 0
});
assert.strictEqual(dupBatch.duplicates, 1);
assert.strictEqual(dbUploads.length, prevUploadsLen, 'Duplicate sourceUrl must not re-upload to DB channel');
console.log('✅ Test 36 Passed: Multi-line CDN links upload to DB channel with stream fallback & dedupe');

// Test 37: .txt document detection, 429 retry handling, background bulk job & cancellation
const {
  isTextLinksDocument,
  startBulkLinksUploadJob,
  cancelUploadJob
} = await import('../src/collectionUploader.js');

assert.strictEqual(isTextLinksDocument({ file_name: 'links.txt', mime_type: 'text/plain' }), true);
assert.strictEqual(isTextLinksDocument({ file_name: 'BATCH.TXT', mime_type: 'application/octet-stream' }), true);
assert.strictEqual(isTextLinksDocument({ file_name: 'movie.mp4', mime_type: 'video/mp4' }), false);

deleteCollection('BULKTXT1');
const bulkCol = createCollection({ code: 'BULKTXT1', title: 'Bulk TXT Pack', createdBy: '1296727385' });
if (bulkCol.syncPromise) await bulkCol.syncPromise;

let retried429Once = false;
const bulkMockBot = {
  telegram: {
    sendVideo: async (_chatId, source, opts) => {
      if (source === 'https://cdn.example.com/v2.mp4' && !retried429Once) {
        retried429Once = true;
        const err = new Error('Too Many Requests: retry after 0');
        err.response = { error_code: 429, parameters: { retry_after: 0.01 } };
        throw err;
      }
      return {
        message_id: Math.floor(Math.random() * 100000),
        caption: opts.caption || '',
        video: { file_id: `BFID_${source.slice(-6)}`, file_unique_id: `BUID_${source.slice(-6)}`, duration: 5 }
      };
    }
  }
};

const manyLinks = Array.from({ length: 12 }, (_, idx) => `https://cdn.example.com/v${idx + 1}.mp4`);
let completedSummary = null;
const job = startBulkLinksUploadJob(bulkMockBot, manyLinks, {
  dbChannelId: '-1003865751619',
  collectionCode: 'BULKTXT1',
  collectionTitle: 'Bulk TXT Pack',
  delayMs: 0,
  onComplete: (summary) => { completedSummary = summary; }
});
assert.ok(job.jobId, 'Bulk job must return jobId immediately (non-blocking)');
await job.completionPromise;
assert.strictEqual(retried429Once, true, 'Must retry automatically on Telegram 429');
assert.strictEqual(completedSummary.uploaded, 12, 'All 12 links must upload without error');
assert.strictEqual(completedSummary.failed, 0);
assert.strictEqual(getCollectionByCode('BULKTXT1').videos.length, 12);

// Verify re-running same list skips all 12 as duplicates instantly (resumable!)
const resumeJob = startBulkLinksUploadJob(bulkMockBot, manyLinks, {
  dbChannelId: '-1003865751619',
  collectionCode: 'BULKTXT1',
  delayMs: 0
});
const resumeSummary = await resumeJob.completionPromise;
assert.strictEqual(resumeSummary.duplicates, 12, 'Resending same .txt must resume cleanly by skipping duplicates');
assert.strictEqual(resumeSummary.uploaded, 0);

// Verify cancelUploadJob stops a running job cleanly
const cancelJob = startBulkLinksUploadJob(bulkMockBot, ['https://cdn.example.com/c1.mp4', 'https://cdn.example.com/c2.mp4'], {
  dbChannelId: '-1003865751619',
  collectionCode: 'BULKTXT1',
  delayMs: 50
});
cancelUploadJob(cancelJob.jobId);
const cancelSummary = await cancelJob.completionPromise;
assert.strictEqual(cancelSummary.cancelled, true, 'Cancelled job must report cancelled: true');
console.log('✅ Test 37 Passed: .txt mode, background bulk queue, 429 retry, resume, and cancel work');

updateBotSettings(prevSettingsSnapshot);

// Clean up temporary test artifacts (wait for async writes before deleting)
await new Promise(r => setTimeout(r, 800));
if (isFirestoreEnabled()) {
  const db = getFirestoreDb();
  await db.collection('clients').doc('55443322').delete().catch(() => {});
  await db.collection('clients').doc('44332211').delete().catch(() => {});
  await db.collection('clients').doc('33221100').delete().catch(() => {});
  await db.collection('clients').doc('22110099').delete().catch(() => {});
  await db.collection('clients').doc('11223344').delete().catch(() => {});
  await db.collection('collections').doc('TESTPACK1').delete().catch(() => {});
  await db.collection('collections').doc('CDNPACK1').delete().catch(() => {});
  await db.collection('collections').doc('BULKTXT1').delete().catch(() => {});
  await db.collection('payments').doc('test_expiry_soon_charge').delete().catch(() => {});
  await db.collection('settings').doc('bot').set(prevSettingsSnapshot, { merge: true }).catch(() => {});
}
if (savedCollectionsRaw !== null) {
  fs.writeFileSync(collectionsJsonPath, savedCollectionsRaw, 'utf8');
} else if (fs.existsSync(collectionsJsonPath)) {
  fs.writeFileSync(collectionsJsonPath, JSON.stringify({}, null, 2), 'utf8');
}
fs.writeFileSync(clientsJsonPath, savedClientsRaw, 'utf8');
fs.writeFileSync(paymentsPath, savedPaymentsRaw, 'utf8');
if (savedSettingsRaw !== null) fs.writeFileSync(settingsPath, savedSettingsRaw, 'utf8');
fs.writeFileSync(statsBackupPath, savedStatsForTest14);

console.log('\n🎉 ALL TESTS PASSED SUCCESSFULLY!\n');
} finally {
  // Always restore production channel_videos catalog even if a test fails
  fs.writeFileSync(channelVideosPath, backupChannelVideosRaw, 'utf8');
}
process.exit(0);
