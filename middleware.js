// middleware.js — Vercel Edge Middleware untuk melindungi Joyplay.
// Skema token cookie (HARUS identik dengan api/_auth.js):
//   joyplay_session = <encodeURIComponent(username)>.<expiry-unix-detik>.<signature>
//   signature = base64url(HMAC-SHA256(key, "v1.<encodeURIComponent(username)>.<expiry>"))
//   key = SHA-256("joyplay-session-v1\0" + isi persis env JOYPLAY_USERS)

const COOKIE_NAME = 'joyplay_session';
const KEY_PREFIX = 'joyplay-session-v1\0';
// /api/me publik agar app di bawah versi minimum menerima 426 paksa update
// sebelum login (pengumuman tetap hanya untuk sesi valid, dicek di me.js).
const PUBLIC_PATHS = new Set(['/login.html', '/api/login', '/api/logout', '/api/me', '/style.css', '/logo.svg', '/favicon.svg', '/logo.png', '/search.png']);

export const config = {
  matcher: [
    '/',
    '/((?!login\\.html$|api/login$|api/logout$|api/me$|style\\.css$|logo\\.svg$|favicon\\.svg$|logo\\.png$|search\\.png$).+)',
  ],
};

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

function parseCookies(request) {
  const header = request.headers.get('cookie') || '';
  const cookies = Object.create(null);
  header.split(';').forEach((part) => {
    const index = part.indexOf('=');
    if (index === -1) return;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) cookies[name] = value;
  });
  return cookies;
}

function base64UrlToBytes(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  let base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) base64 += '=';
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch (e) {
    return null;
  }
}

function bytesToBase64Url(bytes) {
  let binary = '';
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function verifySessionToken(token, auth) {
  if (!auth.configured || !auth.valid || typeof token !== 'string' || !token) return null;

  const parts = token.split('.');
  if (parts.length < 3) return null;
  const signatureText = parts.pop();
  let sid = '';
  if (parts.length >= 3) sid = parts.pop();
  const expiryText = parts.pop();
  const encodedUsername = parts.join('.');
  if (!encodedUsername || !/^\d+$/.test(expiryText) || !signatureText) return null;

  const expiry = Number(expiryText);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expiry) || expiry <= now) return null;

  let username;
  try {
    username = normalizeUsername(decodeURIComponent(encodedUsername));
  } catch (e) {
    return null;
  }
  if (!username || encodeURIComponent(username) !== encodedUsername) return null;
  if (!Object.prototype.hasOwnProperty.call(auth.users, username)) return null;

  const signature = base64UrlToBytes(signatureText);
  if (!signature || signature.length !== 32 || bytesToBase64Url(signature) !== signatureText) return null;

  const encoder = new TextEncoder();
  const keyBytes = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(KEY_PREFIX + auth.raw),
  );
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const payload = sid ? 'v2.' + encodedUsername + '.' + expiryText + '.' + sid
    : 'v1.' + encodedUsername + '.' + expiryText;
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    encoder.encode(payload),
  );
  return valid ? { username, sid } : null;
}

function unauthorizedJson() {
  return new Response(JSON.stringify({ ok: false, error: 'Silakan masuk terlebih dahulu.' }), {
    status: 401,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export default async function middleware(request) {
  const auth = getAuthConfig();
  if (!auth.configured) return undefined; // Mode terbuka sebelum JOYPLAY_USERS diset.

  const url = new URL(request.url);
  if (PUBLIC_PATHS.has(url.pathname)) return undefined;

  const cookies = parseCookies(request);
  const session = await verifySessionToken(cookies[COOKIE_NAME], auth);
  if (session) {
    if ((session.sid && await isRevoked(session.sid)) || await isBlockedUser(session.username)) {
      // Sesi dikeluarkan dari jauh: tolak seperti belum login.
    } else {
      return undefined;
    }
  }

  if (url.pathname.startsWith('/api/')) return unauthorizedJson();

  const loginUrl = new URL('/login.html', request.url);
  return Response.redirect(loginUrl, 302);
}


// Cek sesi dikeluarkan (kick) di KV; gagal KV = fail-open agar tidak terkunci total.
const revokedCache = new Map();
async function isBlockedUser(username) {
  return kvSismember('joyplay:blocked', username);
}
async function isRevoked(sid) {
  return kvSismember('joyplay:sessions:revoked', sid);
}
async function kvSismember(kvKey, sid) {
  const cacheKey = kvKey + ':' + sid;
  const hit = revokedCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 30000) return hit.value;
  let url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
  let token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  if (!url || !token) {
    for (const key of Object.keys(process.env)) {
      const m = key.match(/^(.*_)KV_REST_API_URL$/);
      if (m && process.env[key] && process.env[m[1] + 'KV_REST_API_TOKEN']) {
        url = process.env[key]; token = process.env[m[1] + 'KV_REST_API_TOKEN']; break;
      }
    }
  }
  if (!url || !token) return false;
  try {
    const res = await fetch(url.replace(/\/+$/, ''), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(['SISMEMBER', kvKey, sid]),
    });
    const data = await res.json().catch(() => null);
    const value = !!(data && data.result === 1);
    revokedCache.set(cacheKey, { value, at: Date.now() });
    return value;
  } catch (e) { return false; }
}
