import { DurableObject } from 'cloudflare:workers';
import { generateId, isUuid, normalizeId } from '../public/protocol.js';

const encoder = new TextEncoder();
const ringTime = 30_000;
const defaultIce = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

function randomToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function hash(value) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return new Uint8Array(bytes);
}

function equalHash(a, b) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

async function iceServers(env, id) {
  const urls = (env.TURN_URLS ?? '').split(',').map(url => url.trim()).filter(url => /^turns?:[^\s]+$/.test(url));
  if (!urls.length || !env.TURN_SHARED_SECRET) return defaultIce;
  const username = `${Math.floor(Date.now() / 1000) + 12 * 60 * 60}:${id}`;
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.TURN_SHARED_SECRET), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(username));
  return [...defaultIce, { urls, username, credential: btoa(String.fromCharCode(...new Uint8Array(signature))) }];
}

function errorResponse(message, status) {
  return new Response(message, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/ws' && url.pathname !== '/admin/reports') return env.ASSETS.fetch(request);
    const localhost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !localhost) return errorResponse('HTTPS is required.', 403);
    if (request.method !== 'GET') return errorResponse('Method not allowed.', 405);

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return errorResponse('WebSocket required.', 426);
      if (request.headers.get('Origin') !== url.origin) return errorResponse('Origin not allowed.', 403);
    } else {
      const token = env.REPORT_REVIEW_TOKEN;
      const auth = request.headers.get('Authorization') ?? '';
      if (!token || token.length < 24) return errorResponse('Report review is disabled.', 404);
      if (auth.length > 1024 || !equalHash(await hash(auth), await hash(`Bearer ${token}`))) {
        return errorResponse('Unauthorized.', 401);
      }
    }

    return env.DIRECTORY.getByName('relay-directory-v1').fetch(request);
  },
};

class RequestError extends Error {}

function requireAction(condition, message) {
  if (!condition) throw new RequestError(message);
}

export class RelayDirectory extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.online = new Map();
    this.connecting = new WeakSet();
    this.limits = new WeakMap();
    for (const ws of ctx.getWebSockets()) {
      const state = ws.deserializeAttachment();
      if (state?.id && ws.readyState === 1) this.online.set(state.id, ws);
    }
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS person (id TEXT PRIMARY KEY, digest BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS relationship (
        low TEXT NOT NULL, high TEXT NOT NULL, inviter TEXT NOT NULL, accepted INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (low, high)
      );
      CREATE INDEX IF NOT EXISTS relationship_high ON relationship(high);
      CREATE TABLE IF NOT EXISTS block (
        by_id TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY (by_id, target)
      );
      CREATE TABLE IF NOT EXISTS report (
        by_id TEXT NOT NULL, target TEXT NOT NULL, reason TEXT NOT NULL, timestamp INTEGER NOT NULL,
        PRIMARY KEY (by_id, target)
      );
      CREATE INDEX IF NOT EXISTS report_timestamp ON report(timestamp DESC);
      CREATE TABLE IF NOT EXISTS call (
        id TEXT PRIMARY KEY, caller TEXT NOT NULL UNIQUE, callee TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS call_expires ON call(expires);
      CREATE TABLE IF NOT EXISTS bucket (key TEXT PRIMARY KEY, expires INTEGER NOT NULL, used INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS bucket_expires ON bucket(expires);
    `);
  }

  async fetch(request) {
    if (new URL(request.url).pathname === '/admin/reports') {
      const before = Number(new URL(request.url).searchParams.get('before')) || Date.now() + 1;
      const reports = this.sql.exec('SELECT * FROM report WHERE timestamp < ? ORDER BY timestamp DESC LIMIT 100', before).toArray();
      return Response.json({ reports }, {
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" },
      });
    }
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const now = Date.now();
    this.sql.exec('DELETE FROM bucket WHERE expires <= ?', now);
    if (!this.take(`connect:${ip}`, 100, 60_000)) return errorResponse('Please try again in a minute.', 429);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ ip, opened: now });
    return new Response(null, { status: 101, webSocket: client });
  }

  take(key, limit, period) {
    const now = Date.now();
    const row = this.sql.exec(`
      INSERT INTO bucket(key, expires, used) VALUES (?, ?, 1)
      ON CONFLICT(key) DO UPDATE SET
        expires = CASE WHEN expires <= ? THEN excluded.expires ELSE expires END,
        used = CASE WHEN expires <= ? THEN 1 ELSE MIN(used + 1, ?) END
      RETURNING used
    `, key, now + period, now, now, limit + 1).one();
    return row.used <= limit;
  }

  send(ws, data) {
    if (ws?.readyState === 1) {
      try { ws.send(JSON.stringify(data)); } catch {}
    }
  }

  tell(id, data) {
    this.send(this.online.get(id), data);
  }

  rows(id, kind) {
    return this.sql.exec(
      'SELECT low, high, inviter FROM relationship WHERE accepted = ? AND (low = ? OR high = ?)',
      kind, id, id,
    ).toArray();
  }

  update(id) {
    if (!this.isOnline(id)) return;
    const other = row => row.low === id ? row.high : row.low;
    this.tell(id, {
      type: 'directory',
      friends: this.rows(id, 1).map(row => ({ id: other(row), online: this.isOnline(other(row)) })),
      requests: this.rows(id, 0).map(row => ({ id: other(row), incoming: row.inviter !== id })),
      blocked: this.sql.exec('SELECT target FROM block WHERE by_id = ?', id).toArray().map(row => row.target),
    });
  }

  isOnline(id) {
    return this.online.get(id)?.readyState === 1;
  }

  presence(id, online) {
    for (const row of this.rows(id, 1)) {
      this.tell(row.low === id ? row.high : row.low, { type: 'presence', id, online });
    }
  }

  async authenticate(ws, message, state) {
    requireAction(Date.now() - state.opened < 15_000, 'Connection timed out. Refresh to try again.');
    requireAction(!this.connecting.has(ws), 'Authentication is already in progress.');
    this.connecting.add(ws);
    let id = normalizeId(message.id);
    let token = message.token;
    if (message.id !== undefined || message.token !== undefined) {
      requireAction(id && typeof token === 'string' && /^[a-f0-9]{64}$/.test(token), 'This browser’s saved identity could not be verified.');
      const row = this.sql.exec('SELECT digest FROM person WHERE id = ?', id).toArray()[0];
      requireAction(row && equalHash(new Uint8Array(row.digest), await hash(token)), 'This browser’s saved identity could not be verified.');
      token = undefined;
    } else {
      requireAction(this.take(`register:${state.ip}`, 25, 3_600_000), 'Too many new IDs from this network. Try again later.');
      token = randomToken();
      const digest = await hash(token);
      do {
        id = generateId();
      } while (!this.sql.exec('INSERT OR IGNORE INTO person VALUES (?, ?) RETURNING id', id, digest).toArray().length);
    }
    const ice = await iceServers(this.env, id);
    if (ws.readyState !== 1) return;
    const previous = this.online.get(id);
    if (previous) {
      this.detach(previous);
      previous.close(4001, 'This ID is open in another tab.');
    } else {
      const abandoned = this.callFor(id);
      if (abandoned) this.finishCall(abandoned, 'disconnected', id);
    }
    ws.serializeAttachment({ id });
    this.online.set(id, ws);
    this.send(ws, { type: 'ready', id, token, ice });
    this.update(id);
    this.presence(id, true);
  }

  async webSocketMessage(ws, raw) {
    const state = ws.deserializeAttachment();
    let message;
    try {
      requireAction(typeof raw === 'string' && raw.length <= 48_000, 'Invalid message size.');
      try { message = JSON.parse(raw); } catch { throw new RequestError('Invalid message.'); }
      requireAction(message && typeof message === 'object' && !Array.isArray(message), 'Invalid message.');
      if (!state?.id) {
        requireAction(message.type === 'hello' && state, 'Authenticate first.');
        return await this.authenticate(ws, message, state);
      }
      if (this.online.get(state.id) !== ws) return;
      const now = Date.now();
      const limit = this.limits.get(ws);
      const count = limit && now - limit.time < 10_000 ? limit : { time: now, used: 0 };
      this.limits.set(ws, count);
      if (++count.used > 350) {
        this.detach(ws);
        ws.close(4008, 'Too many requests.');
        return;
      }
      await this.action(state.id, message);
      if (isUuid(message.rid)) this.send(ws, { type: 'ok', rid: message.rid });
    } catch (error) {
      if (!(error instanceof RequestError)) console.error('Relay request error', error.name);
      const detail = error instanceof RequestError ? error.message : 'Something went wrong. Please try again.';
      this.send(ws, { type: 'error', rid: isUuid(message?.rid) ? message.rid : undefined, detail });
      if (!state?.id) ws.close(4003, 'Identity verification failed.');
    }
  }

  async action(id, message) {
    if (message.type === 'sync') return this.update(id);
    const target = normalizeId(message.target);
    requireAction(target && target !== id, 'Enter a valid ID belonging to someone else.');
    const [low, high] = [id, target].sort();
    const relation = this.sql.exec('SELECT inviter, accepted FROM relationship WHERE low = ? AND high = ?', low, high).toArray()[0];
    switch (message.type) {
      case 'invite': {
        requireAction(this.take(`invite:${id}`, 15, 60_000), 'Too many requests. Try again in a minute.');
        requireAction(!relation, relation?.accepted ? 'You’re already connected.' : 'A request is already pending.');
        const exists = this.sql.exec('SELECT id FROM person WHERE id = ?', target).toArray().length;
        const blocked = this.sql.exec('SELECT 1 FROM block WHERE (by_id = ? AND target = ?) OR (by_id = ? AND target = ?)', id, target, target, id).toArray().length;
        requireAction(exists && !blocked, 'This ID is unavailable. Check it and try again.');
        requireAction(this.rows(id, 0).length < 40 && this.rows(target, 0).length < 40, 'The request list is full.');
        this.sql.exec('INSERT INTO relationship(low, high, inviter) VALUES (?, ?, ?)', low, high, id);
        break;
      }
      case 'invite-answer':
        requireAction(relation && !relation.accepted && relation.inviter === target, 'This request is no longer available.');
        if (message.accept === true) {
          requireAction(this.rows(id, 1).length < 100 && this.rows(target, 1).length < 100, 'The friends list is full.');
          this.sql.exec('UPDATE relationship SET accepted = 1 WHERE low = ? AND high = ?', low, high);
        } else {
          this.sql.exec('DELETE FROM relationship WHERE low = ? AND high = ?', low, high);
        }
        break;
      case 'block':
        requireAction(relation || this.sql.exec('SELECT id FROM person WHERE id = ?', target).toArray().length, 'This ID is unavailable.');
        this.sql.exec('INSERT OR IGNORE INTO block VALUES (?, ?)', id, target);
        // A block also removes an existing connection or request.
      case 'remove': {
        this.sql.exec('DELETE FROM relationship WHERE low = ? AND high = ?', low, high);
        const call = this.callFor(id);
        if (call && [call.caller, call.callee].includes(target)) this.finishCall(call, 'ended');
        break;
      }
      case 'unblock':
        this.sql.exec('DELETE FROM block WHERE by_id = ? AND target = ?', id, target);
        break;
      case 'report': {
        requireAction(relation || this.sql.exec('SELECT 1 FROM block WHERE by_id = ? AND target = ?', id, target).toArray().length, 'This contact is no longer available.');
        const description = typeof message.reason === 'string' ? message.reason.trim() : '';
        requireAction(description.length > 0 && description.length <= 500, 'Enter a reason up to 500 characters.');
        requireAction(this.take(`report:${id}`, 10, 3_600_000), 'Too many reports. Try again later.');
        this.sql.exec('INSERT OR REPLACE INTO report VALUES (?, ?, ?, ?)', id, target, description, Date.now());
        return;
      }
      case 'signal':
        requireAction(relation?.accepted && this.isOnline(target), 'Your friend is offline.');
        this.relaySignal(id, target, message);
        return;
      case 'call-start':
      case 'call-answer':
      case 'call-end':
      case 'media-state':
        requireAction(relation?.accepted, 'You’re no longer connected.');
        return this.callAction(id, target, message);
      default:
        throw new RequestError('Unknown action.');
    }
    this.update(id);
    this.update(target);
  }

  relaySignal(id, target, message) {
    const { kind, epoch, description, candidate } = message;
    const update = { type: 'signal', from: id, kind, epoch };
    if (kind === 'offer' || kind === 'answer') {
      requireAction(isUuid(epoch) && typeof description === 'string' && description.length <= 40_000 &&
        (kind === 'offer' ? id < target : id > target), 'Invalid peer description.');
      update.description = description;
    } else if (kind === 'ice') {
      requireAction(isUuid(epoch) && candidate && typeof candidate.candidate === 'string' && candidate.candidate.length <= 1500, 'Invalid peer candidate.');
      update.candidate = {
        candidate: candidate.candidate,
        sdpMid: typeof candidate.sdpMid === 'string' ? candidate.sdpMid.slice(0, 20) : null,
        sdpMLineIndex: Number.isInteger(candidate.sdpMLineIndex) ? candidate.sdpMLineIndex : null,
      };
    } else {
      requireAction(kind === 'wake' && id > target, 'Invalid peer signal.');
    }
    this.tell(target, update);
  }

  callFor(id) {
    return this.sql.exec('SELECT * FROM call WHERE caller = ? OR callee = ?', id, id).toArray()[0];
  }

  announceCall(call, state, endedBy) {
    for (const [id, peer] of [[call.caller, call.callee], [call.callee, call.caller]]) {
      this.tell(id, { type: 'call', id: call.id, peer, state, outgoing: id === call.caller, endedBy });
    }
  }

  finishCall(call, state, endedBy) {
    this.sql.exec('DELETE FROM call WHERE id = ?', call.id);
    this.announceCall(call, state, endedBy);
  }

  async callAction(id, target, message) {
    const now = Date.now();
    this.expireCalls(now);
    const call = this.callFor(id);
    if (message.type === 'call-start') {
      requireAction(this.isOnline(target), 'Your friend is offline.');
      requireAction(!call && !this.callFor(target), 'One of you is already in a call.');
      const callId = crypto.randomUUID();
      const expiry = now + ringTime;
      this.sql.exec('INSERT INTO call VALUES (?, ?, ?, ?)', callId, id, target, expiry);
      this.announceCall({ id: callId, caller: id, callee: target }, 'ringing');
      await this.scheduleAlarm();
      return;
    }
    requireAction(call?.id === message.callId && [call.caller, call.callee].includes(target), 'This call has already ended.');
    switch (message.type) {
      case 'call-answer':
        requireAction(call.callee === id && call.expires > now, 'This call is no longer ringing.');
        if (message.accept === true) {
          this.sql.exec('UPDATE call SET expires = 0 WHERE id = ?', call.id);
          this.announceCall(call, 'active');
        } else {
          this.finishCall(call, 'declined', id);
        }
        break;
      case 'call-end':
        this.finishCall(call, 'ended', id);
        break;
      case 'media-state':
        requireAction(call.expires === 0, 'Accept the call before sharing media.');
        this.tell(target, {
          type: 'media-state', callId: call.id, from: id,
          mic: message.mic === true, camera: message.camera === true, screen: message.screen === true,
        });
        break;
    }
  }

  expireCalls(now) {
    for (const call of this.sql.exec('SELECT * FROM call WHERE expires > 0 AND expires <= ?', now).toArray()) {
      this.finishCall(call, 'missed');
    }
  }

  async scheduleAlarm() {
    const next = this.sql.exec('SELECT MIN(expires) AS time FROM call WHERE expires > 0').one().time;
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  async alarm() {
    this.expireCalls(Date.now());
    await this.scheduleAlarm();
  }

  detach(ws) {
    const id = ws.deserializeAttachment()?.id;
    if (!id || this.online.get(id) !== ws) return;
    this.online.delete(id);
    const call = this.callFor(id);
    if (call) this.finishCall(call, 'disconnected', id);
    this.presence(id, false);
  }

  webSocketClose(ws) {
    this.detach(ws);
    if (ws.readyState === 2) ws.close();
  }

  webSocketError(ws) {
    this.detach(ws);
    try { ws.close(1011, 'Connection interrupted.'); } catch {}
  }
}
