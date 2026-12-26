import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { getFirestoreDb, getFirestoreStatus } from './firebase.js';
import { updateBotSettings, getBotSettings } from './storage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const envPath = path.join(__dirname, '../.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

async function migrateEnvToFirestore() {
  console.log('Migrating runtime .env settings into Cloud Firestore (settings/bot)...');

  const status = getFirestoreStatus();
  if (!status.enabled) {
    console.error('❌ Firestore is not connected:', status.error || 'No credentials found');
    process.exit(1);
  }

  const db = getFirestoreDb();
  const patch = {
    adminChatId: process.env.ADMIN_CHAT_ID ? String(process.env.ADMIN_CHAT_ID).trim() : '',
    channelId: (process.env.CHANNEL_ID || process.env.TELEGRAM_CHANNEL || '').trim(),
    autoSendOnStart: process.env.AUTO_SEND_ON_START === 'true',
    stars1DayPrice: parseInt(process.env.STARS_1DAY_PRICE || '50', 10),
    freeVideosLimit: parseInt(process.env.FREE_VIDEOS_LIMIT ?? '1', 10),
    protectFreeVideos: process.env.PROTECT_FREE_VIDEOS !== 'false',
    rateLimitSeconds: parseInt(process.env.RATE_LIMIT_SECONDS || '3', 10),
    expiryRemindersEnabled: process.env.EXPIRY_REMINDERS_ENABLED !== 'false',
    migratedFromEnvAt: new Date().toISOString()
  };

  const updated = updateBotSettings(patch);
  await db.collection('settings').doc('bot').set(updated, { merge: true });

  console.log('✅ Successfully migrated runtime config into Firestore settings/bot:');
  console.log(JSON.stringify(getBotSettings(), null, 2));
  console.log('\nYou can now edit these values directly in Firebase Console or via /settings and /set inside Telegram with NO bot restart required.');
  process.exit(0);
}

migrateEnvToFirestore().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
