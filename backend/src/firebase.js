import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let db = null;
let isInitialized = false;
let firestoreMeta = {
  enabled: false,
  provider: 'Local JSON Storage',
  projectId: process.env.FIREBASE_PROJECT_ID || null,
  source: null,
  error: null
};

/**
 * Safely parse a service account JSON string that may be minified,
 * multi-line, wrapped in extra quotes, Base64-encoded, or contain
 * unescaped newlines inside the private_key field (common when pasting into Render UI).
 */
function parseServiceAccountInput(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    throw new Error('Empty service account input');
  }

  let cleaned = rawInput.trim();

  // Strip accidental surrounding single/double/backtick quotes
  if (
    (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith('`') && cleaned.endsWith('`'))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  // Handle Base64-encoded JSON automatically
  if (!cleaned.startsWith('{')) {
    try {
      const decoded = Buffer.from(cleaned, 'base64').toString('utf-8').trim();
      if (decoded.startsWith('{')) {
        cleaned = decoded;
      }
    } catch {
      // Fall through to JSON parsing
    }
  }

  // Attempt 1: Standard JSON.parse
  try {
    const parsed = JSON.parse(cleaned);
    if (typeof parsed === 'string') {
      return normalizeServiceAccount(JSON.parse(parsed));
    }
    return normalizeServiceAccount(parsed);
  } catch {
    // Attempt 2: Repair unescaped literal newlines inside JSON string values (e.g. Render multi-line paste)
    let inString = false;
    let escaped = false;
    let repaired = '';
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (escaped) {
        repaired += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        repaired += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        repaired += ch;
        continue;
      }
      if (inString && (ch === '\n' || ch === '\r')) {
        if (ch === '\n') repaired += '\\n';
        continue;
      }
      repaired += ch;
    }

    const parsed = JSON.parse(repaired);
    return normalizeServiceAccount(parsed);
  }
}

function normalizeServiceAccount(obj) {
  if (!obj || typeof obj !== 'object') {
    throw new Error('Service account is not a valid JSON object');
  }
  if (obj.private_key && typeof obj.private_key === 'string') {
    obj.private_key = obj.private_key.replace(/\\n/g, '\n');
  }
  return obj;
}

function stripWrappingQuotes(str) {
  if (!str) return '';
  let s = str.trim();
  if (
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith('"') && s.endsWith('"'))
  ) {
    s = s.slice(1, -1);
  }
  return s;
}

export function initFirestore() {
  if (isInitialized) return db;

  try {
    let credential = null;
    let detectedProjectId = process.env.FIREBASE_PROJECT_ID || null;
    let source = null;

    // Option 1: Base64-encoded JSON via FIREBASE_SERVICE_ACCOUNT_BASE64
    if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
      const decoded = Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64.trim(), 'base64').toString('utf-8');
      const parsed = parseServiceAccountInput(decoded);
      credential = cert(parsed);
      detectedProjectId = parsed.project_id || detectedProjectId;
      source = 'FIREBASE_SERVICE_ACCOUNT_BASE64';
      console.log(`[Firestore] Initializing using FIREBASE_SERVICE_ACCOUNT_BASE64 for project "${detectedProjectId}"...`);
    }
    // Option 2: Full JSON string via Environment Variable (Recommended for Render)
    else if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const parsed = parseServiceAccountInput(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      credential = cert(parsed);
      detectedProjectId = parsed.project_id || detectedProjectId;
      source = 'FIREBASE_SERVICE_ACCOUNT_JSON';
      console.log(`[Firestore] Initializing using FIREBASE_SERVICE_ACCOUNT_JSON for project "${detectedProjectId}"...`);
    }
    // Option 3: Explicit file path (e.g. ./firebase.json or /etc/secrets/firebase.json)
    else if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
      const candidates = [
        path.isAbsolute(process.env.FIREBASE_SERVICE_ACCOUNT_PATH)
          ? process.env.FIREBASE_SERVICE_ACCOUNT_PATH
          : path.resolve(process.cwd(), process.env.FIREBASE_SERVICE_ACCOUNT_PATH),
        path.resolve(__dirname, '..', process.env.FIREBASE_SERVICE_ACCOUNT_PATH),
        `/etc/secrets/${path.basename(process.env.FIREBASE_SERVICE_ACCOUNT_PATH)}`
      ];

      const foundPath = candidates.find(p => fs.existsSync(p));
      if (foundPath) {
        const fileContent = parseServiceAccountInput(fs.readFileSync(foundPath, 'utf-8'));
        credential = cert(fileContent);
        detectedProjectId = fileContent.project_id || detectedProjectId;
        source = `file:${path.basename(foundPath)}`;
        console.log(`[Firestore] Initializing using file at "${foundPath}" for project "${detectedProjectId}"...`);
      } else {
        throw new Error(`FIREBASE_SERVICE_ACCOUNT_PATH file not found: ${process.env.FIREBASE_SERVICE_ACCOUNT_PATH}`);
      }
    }
    // Option 4: Individual environment variables
    else if (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
      const privateKey = stripWrappingQuotes(process.env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, '\n');
      credential = cert({
        projectId: stripWrappingQuotes(process.env.FIREBASE_PROJECT_ID),
        clientEmail: stripWrappingQuotes(process.env.FIREBASE_CLIENT_EMAIL),
        privateKey
      });
      detectedProjectId = stripWrappingQuotes(process.env.FIREBASE_PROJECT_ID);
      source = 'FIREBASE_ENV_VARS';
      console.log(`[Firestore] Initializing using environment variables for project "${detectedProjectId}"...`);
    }
    // Option 5: Default secret file locations (local dev or Render Secret Files at /etc/secrets/)
    else {
      const defaultCandidates = [
        path.resolve(process.cwd(), 'firebase.json'),
        path.resolve(__dirname, '../firebase.json'),
        '/etc/secrets/firebase.json',
        path.resolve(process.cwd(), 'serviceAccountKey.json'),
        path.resolve(__dirname, '../serviceAccountKey.json'),
        '/etc/secrets/serviceAccountKey.json'
      ];

      const foundDefault = defaultCandidates.find(p => fs.existsSync(p));
      if (foundDefault) {
        const fileContent = parseServiceAccountInput(fs.readFileSync(foundDefault, 'utf-8'));
        credential = cert(fileContent);
        detectedProjectId = fileContent.project_id || detectedProjectId;
        source = `file:${foundDefault}`;
        console.log(`[Firestore] Found credentials at "${foundDefault}" for project "${detectedProjectId}"...`);
      }
    }

    if (credential) {
      const apps = getApps();
      const app = !apps.length ? initializeApp({ credential }) : apps[0];
      db = getFirestore(app);
      try {
        db.settings({ ignoreUndefinedProperties: true });
      } catch {
        // Ignore if settings were already applied on hot-reload
      }
      isInitialized = true;
      firestoreMeta = {
        enabled: true,
        provider: 'Google Cloud Firestore',
        projectId: detectedProjectId,
        source,
        error: null
      };
      console.log('✅ [Firestore] Successfully connected to Google Cloud Firestore!');
      return db;
    }

    firestoreMeta = {
      enabled: false,
      provider: 'Local JSON Storage',
      projectId: detectedProjectId,
      source: null,
      error: 'No Firebase credentials configured (set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT_BASE64 in Render Environment).'
    };
  } catch (err) {
    console.error('⚠️ [Firestore] Failed to initialize Firestore:', err.message);
    firestoreMeta = {
      enabled: false,
      provider: 'Local JSON Storage',
      projectId: process.env.FIREBASE_PROJECT_ID || null,
      source: null,
      error: err.message
    };
  }

  isInitialized = true;
  console.log('ℹ️ [Firestore] Falling back to local JSON storage:', firestoreMeta.error || 'No credentials detected.');
  return null;
}

export function getFirestoreDb() {
  if (!isInitialized) {
    return initFirestore();
  }
  return db;
}

export function isFirestoreEnabled() {
  const firestore = getFirestoreDb();
  return Boolean(firestore);
}

export function getFirestoreStatus() {
  if (!isInitialized) {
    initFirestore();
  }
  return { ...firestoreMeta };
}
