#!/usr/bin/env node
// DARK WAR — ONLINE server (Update 14). Zero dependencies: plain Node.js 18+.
//
//   node online/server.js                  (port 8787, or PORT=10000 node online/server.js)
//
// What it does (and nothing more):
//   1. serves the game page (public/index.html)
//   2. relays messages between the two players of a room over a WebSocket (/online)
// The match itself runs on the room creator's device (host-authoritative, src/net/netcore.js) — exactly the
// netcode of LOCAL WI-FI play, only the relay now lives on the internet. Because both players connect OUT to
// this server over HTTPS/WSS, there is no peer-to-peer link: NAT / firewalls / mobile carriers don't matter.
//
// Update 19 — JOIN BY CODE. Each room gets a short ROOM CODE (4 digits) that the creator reads out / sends to a friend,
// who types it into ONLINE → JOIN. How codes stay safe and unambiguous:
//   · generated with crypto.randomInt and checked against every LIVE room's code before it is handed out (the server
//     is one Node.js process, so creating a room — pick a code, check it, store it — happens in one step: two rooms can
//     never end up with the same code);
//   · a code that belonged to a room that has closed is RETIRED for 10 minutes (not reissued), so someone typing an
//     old code is told "that room has closed" instead of landing in a stranger's new room;
//   · codes are ALWAYS exactly 4 digits (Nov 30): random first; if that keeps colliding, a full scan finds any free code;
//     if all 10,000 are live (never happens in practice) the server says it is busy instead of handing out a longer code;
//   · wrong codes are rate-limited per connection address (10 a minute), so codes can't be guessed by brute force;
//   · a code only lets ONE guest in; once the room is full, the code just answers "full"; it dies with the room.
// The code is only a way to FIND the room. Inside, rooms still have their 12-character random id (72 bits,
// crypto.randomBytes), one host + one guest. Each seat gets a secret
// per-seat token (128 bits) that only that browser tab keeps (sessionStorage) — it is what lets a player who
// refreshes take their own seat back, and what stops a third person from taking it. No accounts, no API keys,
// nothing secret is shipped to the client except that player's own seat token.
//
// Dec 1 — INVITE LINKS. Each room also gets a random 8-character INVITE KEY (48 bits) that only the host is told. The
// host's COPY INVITE LINK button builds  https://<this server>/?join=<code>&k=<key>. Opening it sends the SAME "join"
// message as typing the code, plus the key. The server finds the room by its code (exactly like a typed code) and then
// checks the key: a link whose room has closed can never land in a newer room that was later given the same code.
// Wrong keys count as wrong codes for the rate limit. /health reports  rooms4: true  so the page can tell this server
// speaks 4-digit codes (an older server that handed out 12-character room ids is reported as "out of date").
//
// Environment (all optional):
//   PORT                port to listen on (hosting providers set this)
//   ALLOWED_ORIGINS     comma-separated list of page origins allowed to open the socket (default: any)
//   GRACE_MS            how long a dropped player's seat is held for a reconnect (default 60000)
//   TEST_LATENCY_MS     add artificial one-way delay to every relayed message (testing only)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = +process.env.PORT || 8787;
const GRACE_MS = +process.env.GRACE_MS || 60000;            // seat kept after a disconnect
const EMPTY_ROOM_MS = +process.env.EMPTY_ROOM_MS || 30 * 60000;   // created but never joined
const ROOM_MAX_MS = 4 * 3600 * 1000;                         // hard cap on a room's life
const MAX_MSG = 512 * 1024, MAX_ROOMS = 2000, MAX_CONN_PER_IP = +process.env.MAX_CONN_PER_IP || 12, CREATES_PER_MIN = +process.env.CREATES_PER_MIN || 15;
const LATENCY = +process.env.TEST_LATENCY_MS || 0;
// Update 18: the game build this server is serving (read once from public/index.html's <meta name="dw-build">)
let BUILD = 'unknown'; try { const m = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8').match(/name="dw-build" content="([^"]*)"/); if (m) BUILD = m[1]; } catch (e) {}
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const PUBLIC = fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public') : path.join(__dirname, '..', 'dist');

// ---------------------------------------------------------------- rooms
const rooms = new Map();        // id -> { id, created, seats: { host: Seat, guest: Seat } }
// Seat: { token, peer (live socket wrapper or null), lostAt }
const newId = () => { let id; do { id = crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, 'x'); } while (rooms.has(id)); return id; };
const newToken = () => crypto.randomBytes(16).toString('base64url');
const ID_RE = /^[A-Za-z0-9]{12}$/;
const CODE_RE = /^\d{4}$/;
const KEY_RE = /^[A-Za-z0-9]{8}$/;   // invite-link key
const newKey = () => crypto.randomBytes(6).toString('base64url').replace(/[-_]/g, 'x');
// A code always travels as a 4-character STRING ("0042" stays "0042"). Anything that isn't a string or a plain
// digits-only value (e.g. the number 42, "12345", "ab12") is invalid — never padded or guessed.
const cleanCode = (v) => (typeof v === 'string' ? v.trim().replace(/[\s-]/g, '') : '');
const codes = new Map();     // live room code -> room id
const retired = new Map();   // code of a closed room -> when it closed (not reissued for RETIRE_MS)
const RETIRE_MS = 10 * 60000, JOIN_FAILS_PER_MIN = 10;
const joinFails = new Map(); // ip -> [timestamps of wrong / dead codes]
function newCode() {
  const free = (c) => !codes.has(c) && !retired.has(c);
  for (let i = 0; i < 400; i++) { const c = String(crypto.randomInt(0, 10000)).padStart(4, '0'); if (free(c)) return c; }
  const start = crypto.randomInt(0, 10000);   // very busy: walk every code once from a random start
  for (let k = 0; k < 10000; k++) { const c = String((start + k) % 10000).padStart(4, '0'); if (free(c)) return c; }
  let old = null; for (const [c, t] of retired) if (!codes.has(c) && (!old || t < old[1])) old = [c, t];   // only retired ones left: reuse the oldest
  if (old) { retired.delete(old[0]); return old[0]; }
  return null;   // all 10,000 codes are in live rooms: "server busy"
}
function closeRoom(r) {   // the ONLY way a room is removed: its code is retired with it
  rooms.delete(r.id); if (r.code) { codes.delete(r.code); retired.set(r.code, Date.now()); }
}
function codeStatus(code, key) {   // key: only for invite links (undefined/'' = a typed code)
  const c = cleanCode(code);
  if (!CODE_RE.test(c)) return 'invalid';
  if (key !== undefined && key !== null && key !== '' && !(typeof key === 'string' && KEY_RE.test(key))) return 'badlink';
  const r = codes.has(c) && rooms.get(codes.get(c));
  if (!r) return key || retired.has(c) ? 'expired' : 'invalid';
  if (key && !tokenEq(r.invite, key)) return 'expired';   // the link's room closed; this code now belongs to a newer room
  if (r.seats.guest) return 'full';
  if (!r.seats.host || !r.seats.host.peer) return 'gone';
  return 'open';
}
const tokenEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

setInterval(() => {   // housekeeping: release seats past their grace period, expire rooms
  const now = Date.now();
  for (const [id, r] of rooms) {
    for (const role of ['host', 'guest']) {
      const s = r.seats[role];
      if (s && !s.peer && now - s.lostAt > GRACE_MS) {
        r.seats[role] = null;
        const other = r.seats[role === 'host' ? 'guest' : 'host'];
        if (other && other.peer) send(other.peer, role === 'host' ? { t: 'closed', why: 'expired' } : { t: 'peer', on: false, role, left: true });
        log(`room ${id}: ${role} seat released (no reconnect)`);
      }
    }
    const h = r.seats.host, g = r.seats.guest;
    const dead = !h || (now - r.created > ROOM_MAX_MS) || (!g && now - r.created > EMPTY_ROOM_MS);
    if (dead) { for (const s of [h, g]) if (s && s.peer) { send(s.peer, { t: 'closed', why: 'expired' }); s.peer.room = null; } closeRoom(r); log(`room ${id}: closed`); }
  }
  for (const [c, t] of retired) if (now - t > RETIRE_MS) retired.delete(c);
  for (const [ip, l] of joinFails) { const k = l.filter(t => now - t < 60000); if (k.length) joinFails.set(ip, k); else joinFails.delete(ip); }
}, 2000);

// ---------------------------------------------------------------- http
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const sec = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
  if (url.pathname === '/health') { res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, sec)); res.end(JSON.stringify({ server: 'dark-war-online', rooms: rooms.size, build: BUILD, rooms4: true, invites: true })); return; }   // Update 18: which game version this copy serves; Dec 1: 4-digit codes + invite links
  if (url.pathname === '/api/room') {   // Update 19: "is this code joinable?" → open / full / gone / expired / invalid / badlink (nothing else)
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, sec)); res.end(JSON.stringify({ status: codeStatus(url.searchParams.get('code') || '', url.searchParams.get('k') || '') })); return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const f = path.join(PUBLIC, 'index.html');
    if (!fs.existsSync(f)) { res.writeHead(500); res.end('Game page not built: run  node tools/build.js'); return; }
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, sec)); fs.createReadStream(f).pipe(res); return;
  }
  if (url.pathname.startsWith('/music/')) { music(req, res, url.pathname.slice(7), sec); return; }   // UU17: the stage songs
  res.writeHead(404, sec); res.end('not found');
});
// The stage songs: only plain file names inside public/music (or the music folder beside this one, in the source tree). Phones ask for a piece
// at a time (Range), so pieces are what they get; a browser may keep what it has heard for a week.
function music(req, res, name, sec) {
  if (!/^[a-z0-9-]+\.mp3$/.test(name) || !['GET', 'HEAD'].includes(req.method)) { res.writeHead(404, sec); res.end('not found'); return; }
  const f = [path.join(PUBLIC, 'music', name), path.join(PUBLIC, '..', '..', 'music', name)].find(p => fs.existsSync(p)); if (!f) { res.writeHead(404, sec); res.end('not found'); return; }
  const size = fs.statSync(f).size, h = Object.assign({}, sec, { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=604800' }), m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let a = 0, b = size - 1, code = 200;
  if (m && (m[1] || m[2])) { if (m[1]) { a = +m[1]; if (m[2]) b = Math.min(b, +m[2]); } else a = Math.max(0, size - +m[2]); if (a > b || a >= size) { res.writeHead(416, Object.assign(h, { 'Content-Range': 'bytes */' + size })); res.end(); return; } code = 206; h['Content-Range'] = `bytes ${a}-${b}/${size}`; }
  h['Content-Length'] = b - a + 1; res.writeHead(code, h); if (req.method === 'HEAD') { res.end(); return; }
  const s = fs.createReadStream(f, { start: a, end: b }); s.on('error', () => res.destroy()); res.on('close', () => s.destroy()); s.pipe(res);
}

// ---------------------------------------------------------------- minimal WebSocket (RFC 6455)
const conns = new Map();   // ip -> count
const creates = new Map(); // ip -> [timestamps]
server.on('upgrade', (req, sock) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const bad = (code) => { sock.write(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`); sock.destroy(); };
  if (new URL(req.url, 'http://x').pathname !== '/online') return bad('404 Not Found');
  if (ORIGINS.length && !ORIGINS.includes(req.headers.origin)) return bad('403 Forbidden');
  if ((conns.get(ip) || 0) >= MAX_CONN_PER_IP) return bad('429 Too Many Requests');
  const key = req.headers['sec-websocket-key']; if (!key) return bad('400 Bad Request');
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  conns.set(ip, (conns.get(ip) || 0) + 1);
  const peer = { sock, ip, room: null, role: null, alive: true, frag: null };
  let buf = Buffer.alloc(0);
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (buf.length > MAX_MSG + 16) { sock.destroy(); return; }
    while (buf.length >= 2) {
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80; let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > MAX_MSG) { sock.destroy(); return; }
      const need = off + (masked ? 4 : 0) + len; if (buf.length < need) return;
      let payload = buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) { const mk = buf.subarray(off, off + 4); payload = Buffer.from(payload.map((b, i) => b ^ mk[i & 3])); }
      buf = buf.subarray(need);
      if (op === 0x8) { sock.end(); return; }
      if (op === 0x9) { sendFrame(sock, payload, 0xA); continue; }
      if (op === 0xA) { peer.alive = true; continue; }
      if (op === 0x1 && !fin) { peer.frag = [payload]; continue; }
      if (op === 0x0) { if (!peer.frag) continue; peer.frag.push(payload); if (!fin) continue; payload = Buffer.concat(peer.frag); peer.frag = null; }
      else if (op !== 0x1) continue;
      peer.alive = true;
      handle(peer, payload.toString('utf8'));
    }
  });
  let closed = false;
  const gone = () => { if (closed) return; closed = true; conns.set(ip, Math.max(0, (conns.get(ip) || 1) - 1)); drop(peer); };
  sock.on('close', gone); sock.on('error', gone);
});
// keep idle sockets alive through hosting proxies (they cut silent connections after ~60 s) and detect dead ones
setInterval(() => {
  for (const r of rooms.values()) for (const s of [r.seats.host, r.seats.guest]) if (s && s.peer) {
    if (!s.peer.alive) { s.peer.sock.destroy(); continue; }
    s.peer.alive = false; sendFrame(s.peer.sock, Buffer.alloc(0), 0x9);
  }
}, 20000);
function sendFrame(sock, data, op = 0x1) {
  const p = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const head = p.length < 126 ? Buffer.from([0x80 | op, p.length]) : p.length < 65536 ? Buffer.from([0x80 | op, 126, p.length >> 8, p.length & 255]) : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); return h; })();
  if (!sock.destroyed) sock.write(Buffer.concat([head, p]));
}
const send = (peer, obj) => peer && sendFrame(peer.sock, JSON.stringify(obj));
const relay = (to, text) => { if (!to) return; if (LATENCY) setTimeout(() => sendFrame(to.sock, text), LATENCY); else sendFrame(to.sock, text); };

function seatTake(peer, r, role, seat) {
  if (seat.peer && seat.peer !== peer) { send(seat.peer, { t: 'closed', why: 'replaced' }); seat.peer.room = null; seat.peer.sock.end(); }
  seat.peer = peer; seat.lostAt = 0; peer.room = r.id; peer.role = role;
  const other = r.seats[role === 'host' ? 'guest' : 'host'];
  send(peer, Object.assign({ t: 'room', code: r.code, id: r.id, role, token: seat.token, peer: !!(other && other.peer) }, role === 'host' ? { invite: r.invite } : {}));   // (id + token: only this seat's owner, for a refresh; invite key: only the host, for the link)
  if (other && other.peer) send(other.peer, { t: 'peer', on: true, role });
}
function handle(peer, text) {
  let msg; try { msg = JSON.parse(text); } catch (e) { return; }
  if (!msg || typeof msg.t !== 'string') return;
  if (msg.t === 'create') {
    if (peer.room) return;
    const now = Date.now(), list = (creates.get(peer.ip) || []).filter(t => now - t < 60000);
    if (list.length >= CREATES_PER_MIN || rooms.size >= MAX_ROOMS) { send(peer, { t: 'error', code: 'busy', error: 'The server is busy — try again in a minute.' }); return; }
    list.push(now); creates.set(peer.ip, list);
    const code = newCode(); if (!code) { send(peer, { t: 'error', code: 'busy', error: 'The server is busy — try again in a minute.' }); return; }
    const r = { id: newId(), code, invite: newKey(), created: now, seats: { host: { token: newToken(), peer: null, lostAt: 0 }, guest: null } };
    rooms.set(r.id, r); codes.set(code, r.id); seatTake(peer, r, 'host', r.seats.host);
    log(`room ${r.id}: created`); return;
  }
  if (msg.t === 'rejoin') {   // a refresh / dropped connection: take your own seat back with its secret token
    if (peer.room) return;
    const id = String(msg.id || ''), r = ID_RE.test(id) && rooms.get(id);
    if (r) for (const role of ['host', 'guest']) { const s = r.seats[role]; if (s && tokenEq(s.token, msg.token)) { seatTake(peer, r, role, s); log(`room ${id}: ${role} rejoined`); return; } }
    send(peer, { t: 'error', code: 'gone', error: 'Your seat in that room is gone (it is held for a minute after you leave).' }); return;
  }
  if (msg.t === 'join') {     // Update 19: join with a ROOM CODE
    if (peer.room) return;
    const now = Date.now(), fails = (joinFails.get(peer.ip) || []).filter(t => now - t < 60000);
    if (fails.length >= JOIN_FAILS_PER_MIN) { send(peer, { t: 'error', code: 'slow', error: 'Too many wrong codes — wait a minute, then try again.' }); return; }
    const fail = (code, error) => { fails.push(now); joinFails.set(peer.ip, fails); send(peer, { t: 'error', code, error }); };
    // Dec 1: a typed code and an invite link both end up here; a link also carries its room's invite key (msg.key)
    const link = msg.key !== undefined && msg.key !== null && msg.key !== '';
    const st = codeStatus(msg.code, link ? msg.key : ''), c = cleanCode(msg.code);
    if (st === 'badlink') return fail('badlink', 'That invite link is broken or incomplete. Ask your friend to copy it again, or type their room code.');
    if (st === 'invalid') return fail('invalid', CODE_RE.test(c) ? `No room has the code ${c}. Check the code with your friend.` : 'A room code is exactly 4 digits.');
    if (st === 'expired') return fail('expired', link ? `That invite link is for a room that has closed (room ${c}). Ask your friend for a new link or code.` : `The room ${c} has closed (it expired or your friend left). Ask for a new code.`);
    if (st === 'gone') return fail('gone', 'The player who made that room has left. Ask them for a new code.');
    if (st === 'full') { send(peer, { t: 'error', code: 'full', error: 'That room already has two players.' }); return; }
    const r = rooms.get(codes.get(c));
    r.seats.guest = { token: newToken(), peer: null, lostAt: 0 }; seatTake(peer, r, 'guest', r.seats.guest);
    log(`room ${r.id}: guest joined`); return;
  }
  if (msg.t === 'leave') { leave(peer); return; }
  if (msg.t === 'ka') return;                     // client keep-alive
  // everything else goes to the other player in the room, untouched
  const r = peer.room && rooms.get(peer.room); if (!r) return;
  const other = r.seats[peer.role === 'host' ? 'guest' : 'host'];
  if (other && other.peer) relay(other.peer, text);
}
function drop(peer) {   // socket closed without "leave": hold the seat for GRACE_MS
  const r = peer.room && rooms.get(peer.room); if (!r) return;
  const s = r.seats[peer.role]; if (!s || s.peer !== peer) return;
  s.peer = null; s.lostAt = Date.now();
  const other = r.seats[peer.role === 'host' ? 'guest' : 'host'];
  if (other && other.peer) send(other.peer, { t: 'peer', on: false, role: peer.role, left: false });
  log(`room ${r.id}: ${peer.role} disconnected (seat held ${GRACE_MS / 1000}s)`);
  peer.room = null;
}
function leave(peer) {  // explicit LEAVE: the seat is freed now; the creator leaving closes the room
  const r = peer.room && rooms.get(peer.room); if (!r) return;
  const role = peer.role, other = r.seats[role === 'host' ? 'guest' : 'host'];
  peer.room = null;
  if (role === 'host') { if (other && other.peer) { send(other.peer, { t: 'closed', why: 'left' }); other.peer.room = null; } closeRoom(r); log(`room ${r.id}: creator left, closed`); return; }
  r.seats.guest = null;
  if (other && other.peer) send(other.peer, { t: 'peer', on: false, role, left: true });
  log(`room ${r.id}: guest left`);
}
const log = (s) => console.log(new Date().toISOString().slice(11, 19), s);

if (require.main === module) server.listen(PORT, () => console.log(`\n  DARK WAR online server on port ${PORT}${LATENCY ? ` (test latency ${LATENCY} ms)` : ''}\n  serving ${path.relative(process.cwd(), PUBLIC) || '.'}/index.html\n`));
module.exports = { server, rooms, codes, retired, newCode };
