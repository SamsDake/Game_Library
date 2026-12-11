// Jetlag sync server — run with: node server.js
// Deploy on VPS: npm install, then node server.js (or pm2 start server.js)
// Set PORT env var if needed (default 8080)
const { WebSocketServer } = require('ws');
const http = require('http');
const http2 = require('http2');
const fs = require('fs');
const { readRecord, commitUpdate } = require('../../shared/sync-state.mjs');
const crypto = require('crypto');
const webpush = require('web-push');
const { applicationDefault, cert, getApps, initializeApp } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');

const PORT = process.env.PORT || 8080;

// ── VAPID keys (generated once, persisted to disk) ────────────────
const VAPID_FILE = './vapid.json';
let vapidKeys;
if (fs.existsSync(VAPID_FILE)) {
  vapidKeys = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
} else {
  vapidKeys = webpush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_FILE, JSON.stringify(vapidKeys));
  console.log('[push] Generated new VAPID keys → vapid.json');
}
// Apple rejects VAPID tokens whose `sub` is a bogus contact (e.g. a `.local`
// domain) with 403 BadJwtToken — must be a real mailto:/https: contact.
webpush.setVapidDetails('mailto:admin@comicsams.cloud', vapidKeys.publicKey, vapidKeys.privateKey);
let fcm = null;
let apns = null;

// Webhook URL is admin-editable from the app's admin panel (POST /discord-webhook),
// so it's mutable and persisted to disk — that override then wins on every boot
// over the env var/hardcoded default, until cleared or changed again.
const DISCORD_WEBHOOK_FILE = './discord-webhook.json';
let DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || '';
const WEBHOOK_ADMIN_KEY = process.env.JETLAG_WEBHOOK_ADMIN_KEY || '';

function canManageWebhook(req) {
  const supplied = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${WEBHOOK_ADMIN_KEY}`);
  return WEBHOOK_ADMIN_KEY.length >= 16 && supplied.length === expected.length
    && crypto.timingSafeEqual(supplied, expected);
}

if (fs.existsSync(DISCORD_WEBHOOK_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(DISCORD_WEBHOOK_FILE, 'utf8'));
    if (typeof saved.url === 'string') DISCORD_WEBHOOK_URL = saved.url;
  } catch { /* ignore corrupt file, keep the default above */ }
}
function saveDiscordWebhook(url) {
  fs.writeFileSync(DISCORD_WEBHOOK_FILE, JSON.stringify({ url }), { mode: 0o600 });
}
// Only accept real Discord webhook URLs — the server does a bare server-side
// POST to whatever this is set to, so an unchecked URL would be an SSRF hole.
const DISCORD_WEBHOOK_RE = /^https:\/\/(discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/;
const DISCORD_HIDERS_MENTION  = '<@&1513568198832951338>';
const DISCORD_SEEKERS_MENTION = '<@&1513568328612839434>';

// ── State ─────────────────────────────────────────────────────────
const GAME_STATE_FILE = './game-state.json';
const phases = ['lobby', 'countdown', 'hunt', 'found', 'leaderboard'];
const isGame = state => phases.includes(state?.phase) && !!state.roles && !!state.found
  && Array.isArray(state.hand) && Array.isArray(state.effects) && Array.isArray(state.notifications)
  && !!state.map && Array.isArray(state.map.cuts);
let record = readRecord(fs, GAME_STATE_FILE, isGame);

function resolveGame(state, previous) {
  if (state?.phase === 'hunt' && state.found?.hider && state.found?.seeker) {
    return { ...state, phase: 'found', huntFrozenAt: Date.now() };
  }
  if (previous?.phase === 'found' && previous.huntFrozenAt && state?.phase === 'found') {
    return { ...state, huntFrozenAt: previous.huntFrozenAt };
  }
  return state;
}

// Push subscriptions persisted to disk so they survive a server restart
// (systemd restarts/deploys would otherwise wipe them and phones only
// re-subscribe when the app is reopened).
const SUBS_FILE = './push-subs.json';
const pushSubs = fs.existsSync(SUBS_FILE) // { 'A': PushSubscription, 'B': PushSubscription }
  ? JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8'))
  : {};
const NATIVE_SUBS_FILE = './native-push-tokens.json';
const nativePushTokens = fs.existsSync(NATIVE_SUBS_FILE) // { 'A': { token, platform }, 'B': { token, platform } }
  ? JSON.parse(fs.readFileSync(NATIVE_SUBS_FILE, 'utf8'))
  : {};

function saveSubs() {
  try { fs.writeFileSync(SUBS_FILE, JSON.stringify(pushSubs)); } catch { /* best-effort persistence */ }
  try { fs.writeFileSync(NATIVE_SUBS_FILE, JSON.stringify(nativePushTokens)); } catch { /* best-effort persistence */ }
}

// ── Push helper ───────────────────────────────────────────────────
function sendPush(device, title, body) {
  const sub = pushSubs[device];
  const native = nativePushTokens[device];
  if (!sub && !native) { console.log(`[push] no subscription for device ${device}`); return; }
  if (sub) {
    webpush.sendNotification(sub, JSON.stringify({ title, body }))
      .then(() => console.log(`[push] web sent to ${device}: ${title}`))
      .catch((err) => {
        const code = err.statusCode;
        console.log(`[push] web FAILED to ${device} (status ${code}): ${err.body || err.message}`);
        if (code === 404 || code === 410) {
          delete pushSubs[device];
          saveSubs();
        }
      });
  }
  if (native) sendNativePush(device, native, title, body);
}

function sendNativePush(device, native, title, body) {
  if (native.platform === 'android') {
    if (!fcm) return;
    fcm.send({
      token: native.token,
      notification: { title, body },
      android: {
        priority: 'high',
        notification: { channelId: 'game' },
      },
    }).then(() => console.log(`[push] native sent to ${device}: ${title}`))
      .catch((err) => {
        console.log(`[push] native FAILED to ${device}: ${err.code || err.message}`);
        if (err.code === 'messaging/registration-token-not-registered') {
          delete nativePushTokens[device];
          saveSubs();
        }
      });
    return;
  }
  if (native.platform === 'ios' && apns) {
    apns.send(native.token, title, body)
      .then(() => console.log(`[push] native sent to ${device}: ${title}`))
      .catch((err) => {
        console.log(`[push] APNs FAILED to ${device} (status ${err.statusCode || 'n/a'}): ${err.message}`);
        if (err.statusCode === 400 || err.statusCode === 410) {
          delete nativePushTokens[device];
          saveSubs();
        }
      });
  }
}

function initFirebase() {
  try {
    if (!getApps().length) {
      const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
        || (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64
          ? Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8')
          : '');
      initializeApp(json
        ? { credential: cert(JSON.parse(json)) }
        : { credential: applicationDefault() });
    }
    return getMessaging();
  } catch (err) {
    console.log(`[push] Firebase native push disabled: ${err.message}`);
    return null;
  }
}

function initApns() {
  const keyId = process.env.APNS_KEY_ID;
  const teamId = process.env.APNS_TEAM_ID;
  const bundleId = process.env.APNS_BUNDLE_ID || 'com.jetlagmobileapp.app';
  const rawKey = process.env.APNS_PRIVATE_KEY
    || (process.env.APNS_PRIVATE_KEY_BASE64
      ? Buffer.from(process.env.APNS_PRIVATE_KEY_BASE64, 'base64').toString('utf8')
      : '');
  if (!keyId || !teamId || !rawKey) {
    console.log('[push] APNs native push disabled: APNS_KEY_ID, APNS_TEAM_ID, and APNS_PRIVATE_KEY are required');
    return null;
  }
  return new ApnsSender({
    keyId,
    teamId,
    bundleId,
    privateKey: rawKey.replace(/\\n/g, '\n'),
    production: String(process.env.APNS_ENV || '').toLowerCase() === 'production',
  });
}

class ApnsSender {
  constructor(config) {
    this.config = config;
    this.jwt = '';
    this.jwtCreatedAt = 0;
    this.host = config.production ? 'api.push.apple.com' : 'api.sandbox.push.apple.com';
  }

  send(deviceToken, title, body) {
    return new Promise((resolve, reject) => {
      const client = http2.connect(`https://${this.host}`);
      const req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${deviceToken}`,
        authorization: `bearer ${this.token()}`,
        'apns-topic': this.config.bundleId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
      });
      let responseBody = '';
      req.setEncoding('utf8');
      req.on('data', chunk => { responseBody += chunk; });
      req.on('response', headers => {
        const status = Number(headers[':status'] || 0);
        req.on('end', () => {
          client.close();
          if (status >= 200 && status < 300) resolve();
          else {
            const err = new Error(responseBody || `APNs returned ${status}`);
            err.statusCode = status;
            reject(err);
          }
        });
      });
      req.on('error', err => {
        client.close();
        reject(err);
      });
      req.end(JSON.stringify({
        aps: {
          alert: { title, body },
          sound: 'default',
        },
      }));
    });
  }

  token() {
    const now = Math.floor(Date.now() / 1000);
    if (this.jwt && now - this.jwtCreatedAt < 50 * 60) return this.jwt;
    const header = base64Url(JSON.stringify({ alg: 'ES256', kid: this.config.keyId }));
    const payload = base64Url(JSON.stringify({ iss: this.config.teamId, iat: now }));
    const input = `${header}.${payload}`;
    const signature = crypto.sign('sha256', Buffer.from(input), {
      key: this.config.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    this.jwt = `${input}.${base64Url(signature)}`;
    this.jwtCreatedAt = now;
    return this.jwt;
  }
}

function base64Url(value) {
  return Buffer.from(value).toString('base64url');
}

fcm = initFirebase();
apns = initApns();

// uids that have already been pushed. Deduping against this set (rather than
// only the previous state snapshot) prevents re-pushing retained notifications
// after a server restart and after an out-of-order state overwrite.
const pushedUids = new Set();
const PUSHED_UIDS_MAX = 200;

function rememberPushed(uid) {
  pushedUids.add(uid);
  if (pushedUids.size > PUSHED_UIDS_MAX) {
    for (const old of pushedUids) {
      if (pushedUids.size <= PUSHED_UIDS_MAX) break;
      pushedUids.delete(old);
    }
  }
}

function diffAndPush(prev, next) {
  if (prev === null) {
    // First state after boot: these notifications were already delivered
    // before the restart — mark them seen without pushing.
    for (const n of (next.notifications || [])) rememberPushed(n.uid);
    return;
  }
  const prevUids = new Set((prev?.notifications || []).map(n => n.uid));
  for (const n of (next.notifications || [])) {
    if (prevUids.has(n.uid) || pushedUids.has(n.uid)) continue;
    rememberPushed(n.uid);
    if (n.to === 'both') {
      sendPush('A', n.title, n.text);
      sendPush('B', n.title, n.text);
    } else {
      const device = Object.entries(next.roles || {}).find(([, r]) => r === n.to)?.[0];
      if (device) sendPush(device, n.title, n.text);
    }
    sendDiscordWebhook(n.title, n.text, n.to);
  }
}

function sendDiscordWebhook(title, text, to) {
  if (!DISCORD_WEBHOOK_URL) return; // cleared from the admin panel — Discord posting is off
  let mention = '';
  if (to === 'both') mention = `${DISCORD_HIDERS_MENTION} ${DISCORD_SEEKERS_MENTION} `;
  else if (to === 'hider') mention = `${DISCORD_HIDERS_MENTION} `;
  else if (to === 'seeker') mention = `${DISCORD_SEEKERS_MENTION} `;

  const content = `${mention}**${title}** — ${text}`;
  const payload = JSON.stringify({
    content,
    allowed_mentions: { roles: ['1513568198832951338', '1513568328612839434'] },
  });

  const url = new URL(DISCORD_WEBHOOK_URL);
  const req = require('https').request({
    hostname: url.hostname,
    path: url.pathname + url.search,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
  }, (res) => {
    if (res.statusCode >= 300) console.log(`[discord] webhook FAILED (status ${res.statusCode}) for: ${title}`);
    else console.log(`[discord] sent: ${title} (to ${to})`);
  });
  req.on('error', (err) => console.log(`[discord] webhook error: ${err.message}`));
  req.end(payload);
}

// ── HTTP server (health + push endpoints) ────────────────────────
const server = http.createServer((req, res) => {
  // CORS for local dev
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (req.method === 'GET' && req.url === '/vapid-public-key') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ publicKey: vapidKeys.publicKey }));
    return;
  }

  if (req.url === '/discord-webhook' && !canManageWebhook(req)) {
    res.writeHead(WEBHOOK_ADMIN_KEY.length >= 16 ? 401 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
    return;
  }

  // The settings screen only needs to know whether a destination exists.
  if (req.method === 'GET' && req.url === '/discord-webhook') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ configured: !!DISCORD_WEBHOOK_URL }));
    return;
  }

  if (req.method === 'POST' && req.url === '/discord-webhook') {
    let body = '';
    req.on('data', chunk => {
      if (body.length <= 4096) body += chunk;
    });
    req.on('end', () => {
      try {
        if (body.length > 4096) throw new Error("Request too large");
        const { url } = JSON.parse(body);
        const trimmed = String(url || '').trim();
        if (trimmed && !DISCORD_WEBHOOK_RE.test(trimmed)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid_webhook_url' }));
          return;
        }
        saveDiscordWebhook(trimmed);
        DISCORD_WEBHOOK_URL = trimmed;
        console.log(`[discord] webhook URL ${trimmed ? 'updated' : 'cleared'} via admin panel`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'bad_request' }));
      }
    });
    return;
  }

  // Locked-phone push test: hit /push-test?device=A to send a canned push.
  if (req.method === 'GET' && req.url.startsWith('/push-test')) {
    const device = new URL(req.url, 'http://x').searchParams.get('device');
    const has = !!pushSubs[device] || !!nativePushTokens[device];
    if (has) sendPush(device, 'Test', 'Locked-phone push test');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ device, subscribed: has }));
    return;
  }

  if (req.method === 'POST' && req.url === '/push-subscribe') {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      try {
        const { device, subscription, nativeToken, platform } = JSON.parse(body);
        if (device && subscription) {
          pushSubs[device] = subscription;
          saveSubs();
          console.log(`[push] Web subscription stored for device ${device}`);
        }
        if (device && nativeToken && ['android', 'ios'].includes(platform)) {
          nativePushTokens[device] = { token: nativeToken, platform };
          saveSubs();
          console.log(`[push] Native ${platform} token stored for device ${device}`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      } catch {
        res.writeHead(400); res.end();
      }
    });
    return;
  }

  res.writeHead(200); res.end('Jetlag sync server');
});

// ── WebSocket ─────────────────────────────────────────────────────
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  console.log(`[+] client connected (total: ${wss.clients.size})`);

  const send = (client, ack, error, retry) => {
    if (client.readyState === 1) client.send(JSON.stringify({
      type: 'snapshot', state: record.state, ack, error, retry,
    }));
  };

  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message?.type === 'hello') {
      send(ws);
    } else if (message?.type === 'update') {
      const previous = record.state;
      try {
        record = commitUpdate(fs, GAME_STATE_FILE, record, message, isGame, resolveGame);
      } catch (error) {
        console.warn('[sync] update failed:', error.message);
        const retry = !!error.code;
        send(ws, retry ? undefined : message.id, 'Could not apply a game update.', retry);
        return;
      }
      for (const client of wss.clients) send(client, client === ws ? message.id : undefined);
      if (previous !== record.state) {
        try { diffAndPush(previous, record.state); }
        catch (error) { console.warn('[push] notification failed:', error.message); }
      }
    }
  });

  ws.on('close', () => console.log(`[-] client disconnected (total: ${wss.clients.size})`));
  ws.on('error', () => { /* connection errors are handled by close/reconnect */ });
});

server.listen(PORT, () => console.log(`Jetlag sync server on :${PORT}`));
