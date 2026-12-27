// api/_auth.js — helper autentikasi bersama untuk serverless function Joyplay.
// Skema token cookie (HARUS identik dengan middleware.js):
//   joyplay_session = <encodeURIComponent(username)>.<expiry-unix-detik>.<signature>
//   signature = base64url(HMAC-SHA256(key, "v1.<encodeURIComponent(username)>.<expiry>"))
//   key = SHA-256("joyplay-session-v1\0" + isi persis env JOYPLAY_USERS)
// Mengubah isi JOYPLAY_USERS otomatis mengganti kunci dan membatalkan semua sesi lama.

const crypto = require('crypto');

const COOKIE_NAME = 'joyplay_session';
const SESSION_MAX_AGE = 30 * 24 * 60 * 60; // 30 hari, dalam detik
const KEY_PREFIX = 'joyplay-session-v1\0';

function normalizeUsername(username) {
  return String(username == null ? '' : username).trim().toLowerCase();
}

function getAuthConfig() {
  const raw = process.env.JOYPLAY_USERS;
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { configured: false, valid: true, raw: '', users: Object.create(null) };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { configured: true, valid: false, raw, users: Object.create(null) };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { configured: true, valid: false, raw, users: Object.create(null) };
  }

  const users = Object.create(null);
  for (const [name, password] of Object.entries(parsed)) {
    const username = normalizeUsername(name);
    if (!username || typeof password !== 'string' || password === '') {
      return { configured: true, valid: false, raw, users: Object.create(null) };
    }
    users[username] = password;
  }

  return { configured: true, valid: true, raw, users };
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest();
}

function timingSafeEqualBuffers(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function verifyPassword(candidate, stored) {
  const password = String(candidate == null ? '' : candidate);
  const expected = String(stored == null ? '' : stored);

  if (expected.startsWith('sha256:')) {
    const hex = expected.slice('sha256:'.length).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hex)) {
      // Tetap lakukan perbandingan dummy agar bentuk kegagalan tidak mudah dibedakan.
      timingSafeEqualBuffers(sha256(password), sha256('joyplay-invalid-password-hash'));
      return false;
    }
    return timingSafeEqualBuffers(sha256(password), Buffer.from(hex, 'hex'));
  }

  // Hash kedua sisi lebih dulu supaya timingSafeEqual selalu membandingkan
  // buffer 32 byte, termasuk bila panjang password berbeda.
  return timingSafeEqualBuffers(sha256(password), sha256(expected));
}

function deriveKey(rawUsers) {
  return sha256(KEY_PREFIX + rawUsers);
}

function signPayload(payload, rawUsers) {
  return crypto.createHmac('sha256', deriveKey(rawUsers)).update(payload).digest('base64url');
}

function createSessionToken(username, rawUsers, sid) {
  const normalized = normalizeUsername(username);
  const expiry = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE;
  const sessionId = String(sid || '');
  const payload = 'v2.' + encodeURIComponent(normalized) + '.' + expiry + '.' + sessionId;
  return encodeURIComponent(normalized) + '.' + expiry + '.' + sessionId + '.' + signPayload(payload, rawUsers);
}

function parseCookies(req) {
  const header = req && req.headers ? (req.headers.cookie || req.headers.Cookie || '') : '';
  const cookies = Object.create(null);
  String(header).split(';').forEach((part) => {
    const index = part.indexOf('=');
    if (index === -1) return;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) cookies[name] = value;
  });
  return cookies;
}

function verifySessionToken(token, config, nowSeconds) {
  if (!config || !config.configured || !config.valid || typeof token !== 'string' || !token) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length < 3) return null;
  const signature = parts.pop();
  let sid = '';
  if (parts.length >= 3) sid = parts.pop();
  const expiryText = parts.pop();
  const encodedUsername = parts.join('.');
  if (!encodedUsername || !/^\d+$/.test(expiryText) || !signature) return null;

  const expiry = Number(expiryText);
  const now = Math.floor(nowSeconds || Date.now() / 1000);
  if (!Number.isSafeInteger(expiry) || expiry <= now) return null;

  let username;
  try {
    username = normalizeUsername(decodeURIComponent(encodedUsername));
  } catch (e) {
    return null;
  }
  if (!username || encodeURIComponent(username) !== encodedUsername) return null;
  if (!Object.prototype.hasOwnProperty.call(config.users, username)) return null;

  const payload = sid
    ? 'v2.' + encodedUsername + '.' + expiryText + '.' + sid
    : 'v1.' + encodedUsername + '.' + expiryText;
  const expected = Buffer.from(signPayload(payload, config.raw), 'utf8');
  const actual = Buffer.from(signature, 'utf8');
  if (!timingSafeEqualBuffers(expected, actual)) return null;

  return { username, sid };
}

function getSession(req, config) {
  const cookies = parseCookies(req);
  return verifySessionToken(cookies[COOKIE_NAME], config || getAuthConfig());
}

function getSessionUsername(req, config) {
  const session = getSession(req, config);
  return session ? session.username : null;
}

function sessionCookie(token) {
  return COOKIE_NAME + '=' + token +
    '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + SESSION_MAX_AGE;
}

function clearedSessionCookie() {
  return COOKIE_NAME + '=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' +
    '; Expires=Thu, 01 Jan 1970 00:00:00 GMT';
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    if (!req.body.trim()) return {};
    return JSON.parse(req.body);
  }
  if (req && typeof req[Symbol.asyncIterator] === 'function') {
    let text = '';
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 16384) throw new Error('Body terlalu besar.');
    }
    if (!text.trim()) return {};
    return JSON.parse(text);
  }
  return {};
}

function sendJson(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json(body);
}

module.exports = {
  COOKIE_NAME,
  SESSION_MAX_AGE,
  normalizeUsername,
  getAuthConfig,
  verifyPassword,
  createSessionToken,
  verifySessionToken,
  parseCookies,
  getSessionUsername,
  getSession,
  signPayload,
  sessionCookie,
  clearedSessionCookie,
  readJsonBody,
  sendJson,
};
