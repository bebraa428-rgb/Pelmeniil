// PELMENIIL: сервер комнат для онлайна. Без зависимостей, нужен только Node.js 16+.
// Запуск:  node server.js   (порт берётся из PORT, по умолчанию 8787)
// Положи рядом PELMENIIL.html — тогда игра открывается прямо по адресу сервера,
// и друзьям ничего вводить не нужно: онлайн сам подключится к этому же серверу.
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 8787;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const rooms = new Map(); // код -> { host, guest } (дуэль) или { host, guests:[{id,s}], size, locked } (2 на 2)

// ---- Общая база аккаунтов (без паролей!) ----
// Хранит только id, ник, почту, роль и флаги бана/удаления. Пароли остаются на устройствах игроков.
// Админские действия требуют код админа: переменная ADMIN_CODE (по умолчанию DIREP0).
const ADMIN_CODE = (process.env.ADMIN_CODE || 'DIREP0').toUpperCase();
const DB_FILE = path.join(__dirname, 'accounts.json');
let db = {}; try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) {}
let saveT = null;
const saveDb = () => { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFile(DB_FILE, JSON.stringify(db), () => {}), 300); };
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' };
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...CORS }); res.end(JSON.stringify(obj)); };
const clean = v => String(v == null ? '' : v).replace(/[<>&"]/g, '').slice(0, 64);
const emailBanned = em => Object.values(db).some(a => a.banned && !a.deleted && a.email === em);
// ---- Рынок: игроки продают ножи друг другу за голду (комиссия 10%) ----
const MARKET_FILE = path.join(__dirname, 'market.json');
let market = []; try { market = JSON.parse(fs.readFileSync(MARKET_FILE, 'utf8')); } catch (e) {}
let saveM = null;
const saveMarket = () => { clearTimeout(saveM); saveM = setTimeout(() => fs.writeFile(MARKET_FILE, JSON.stringify(market.slice(-2000)), () => {}), 300); };
const MARKET_ITEMS = ['butterfly', 'karambit'];
function marketApi(url, m) {
  const me = db[clean(m.seller || m.buyer)];
  if (url !== '/api/market/list' && (!me || me.deleted || me.banned)) return { error: 'Аккаунт не найден или заблокирован. Зайди в игру через сервер ещё раз.' };
  if (url === '/api/market/list') return { items: market.filter(l => l.active).map(l => ({ id: l.id, item: l.item, price: l.price, sellerId: l.sellerId, sellerName: l.sellerName, ts: l.ts })).reverse().slice(0, 100) };
  if (url === '/api/market/sell') {
    const item = clean(m.item), price = Math.trunc(Number(m.price));
    if (!MARKET_ITEMS.includes(item)) return { error: 'Этот предмет нельзя продавать' };
    if (!(price >= 1 && price <= 1000000)) return { error: 'Цена от 1 до 1 000 000' };
    if (market.filter(l => l.active && l.sellerId === me.id).length >= 5) return { error: 'Не больше 5 лотов одновременно' };
    const l = { id: rnd('abcdefghjkmnpqrstuvwxyz23456789', 8), item, price, sellerId: me.id, sellerName: me.name || 'игрок', ts: Date.now(), active: true };
    market.push(l); saveMarket(); return { ok: true, id: l.id };
  }
  const l = market.find(x => x.id === clean(m.id) && x.active);
  if (!l) return { error: 'Лот уже продан или снят' };
  if (url === '/api/market/cancel') {
    if (l.sellerId !== me.id) return { error: 'Это не твой лот' };
    l.active = false; saveMarket(); return { ok: true, item: l.item };
  }
  if (url === '/api/market/buy') {
    if (l.sellerId === me.id) return { error: 'Нельзя купить свой лот' };
    l.active = false; l.sold = true; l.buyerId = me.id; saveMarket();
    const seller = db[l.sellerId]; if (seller) { seller.gold = (seller.gold | 0) + Math.floor(l.price * 0.9); saveDb(); }
    return { ok: true, item: l.item, price: l.price };
  }
  return { error: 'not found' };
}
// ---- Статистика игроков: рекорды убийств (лимит значений 100 000 000) ----
const STATS_FILE = path.join(__dirname, 'stats.json'), STAT_CAP = 100000000;
let stats = {}; try { stats = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')); } catch (e) {}
let saveS = null;
const saveStats = () => { clearTimeout(saveS); saveS = setTimeout(() => fs.writeFile(STATS_FILE, JSON.stringify(stats), () => {}), 500); };
function statsApi(url, m) {
  const id = clean(m.id), acc = db[id];
  if (url === '/api/stats/report') {
    if (!acc || acc.deleted || acc.banned) return { error: 'Аккаунт не найден или заблокирован' };
    const st = stats[id] || (stats[id] = { id, name: '', total: 0, best: 0, wins: 0, matches: 0, elo: 0, ts: 0 });
    const now = Date.now(); if (now - st.ts < 30000) return { error: 'Слишком часто' };
    const kills = Math.max(0, Math.min(60, Math.trunc(Number(m.kills) || 0)));
    st.name = acc.name || st.name || 'игрок'; st.ts = now;
    st.total = Math.min(STAT_CAP, st.total + kills); st.best = Math.min(STAT_CAP, Math.max(st.best, kills));
    st.wins = Math.min(STAT_CAP, st.wins + (m.win ? 1 : 0)); st.matches = Math.min(STAT_CAP, st.matches + 1);
    // рейтинг для званий: победа +25 и +1 за убийство, поражение -12 (не ниже 0)
    st.elo = Math.max(0, Math.min(STAT_CAP, (st.elo | 0) + (m.win ? 25 + kills : m.loss ? -12 + Math.floor(kills / 2) : 0)));
    saveStats(); return { ok: true, me: st };
  }
  if (url === '/api/stats/top') {
    const key = m.sort === 'total' ? 'total' : m.sort === 'wins' ? 'wins' : m.sort === 'elo' ? 'elo' : 'best';
    const rows = Object.values(stats).filter(r => db[r.id] && !db[r.id].deleted && !db[r.id].banned && r.matches > 0)
      .sort((a, b) => b[key] - a[key] || b.total - a.total);
    const pick = r => ({ name: r.name, best: r.best, total: r.total, wins: r.wins, matches: r.matches, elo: r.elo | 0 });
    const idx = rows.findIndex(r => r.id === id);
    return { top: rows.slice(0, 50).map(pick), me: idx >= 0 ? { rank: idx + 1, ...pick(rows[idx]) } : null, players: rows.length };
  }
  return { error: 'not found' };
}
// ---- Быстрый поиск соперника: двое нажавших «БЫСТРЫЙ ПОИСК» попадают в одну комнату ----
const queue = new Map();   // ticket -> { ts, asg, mode }
const rnd = (chars, n) => Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
function quick(m) {
  const t = clean(m.ticket); if (t.length < 6) return { error: 'bad ticket' };
  const now = Date.now();
  for (const [k, v] of queue) if (now - v.ts > (v.asg ? 40000 : 7000)) queue.delete(k);
  if (m.cancel) { queue.delete(t); return { ok: true }; }
  let me = queue.get(t);
  if (me && me.asg) { me.ts = now; return me.asg; }
  if (!me) { me = { ts: now, asg: null, mode: m.mode === '2v2' ? '2v2' : '1v1' }; queue.set(t, me); }
  me.ts = now;
  if (me.mode === '2v2') {
    const waiting = [...queue.entries()].filter(([k, v]) => !v.asg && v.mode === '2v2');
    if (waiting.length >= 4) {
      const group = waiting.slice(0, 4); if (!group.some(([k]) => k === t)) group[3] = [t, me];
      const code = rnd('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 5), pin = rnd('0123456789', 4);
      group.forEach(([k, v], i) => { v.asg = { matched: true, role: i === 0 ? 'host' : 'guest', code, pin, size: 4 }; v.ts = now; });
      return me.asg;
    }
    return { wait: true, waiting: waiting.length, need: 4 };
  }
  for (const [k, v] of queue) {
    if (k !== t && !v.asg && v.mode === '1v1') {
      const code = rnd('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 5), pin = rnd('0123456789', 4);
      v.asg = { matched: true, role: 'host', code, pin }; v.ts = now;
      me.asg = { matched: true, role: 'guest', code, pin };
      return me.asg;
    }
  }
  return { wait: true, waiting: [...queue.values()].filter(v => !v.asg && v.mode === '1v1').length };
}
function api(req, res, url) {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  let body = '';
  req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
  req.on('end', () => {
    let m = {}; try { m = body ? JSON.parse(body) : {}; } catch (e) { return json(res, 400, { error: 'bad json' }); }
    if (url.startsWith('/api/market/')) return json(res, 200, marketApi(url, m));
    if (url.startsWith('/api/stats/')) return json(res, 200, statsApi(url, m));
    if (url === '/api/quick') return json(res, 200, quick(m));
    if (url === '/api/ping') return json(res, 200, { server: 'pelmeniil', version: 'team-v5' });
    if (url === '/api/sync') {
      const id = clean(m.id), email = clean(m.email).toLowerCase();
      if (!/^\d{8}$/.test(id)) return json(res, 400, { error: 'bad id' });
      let a = db[id];
      if (!a) a = db[id] = { id, created: Date.now() };
      if (a.deleted) return json(res, 200, { deleted: true, banned: !!a.banned });
      a.name = clean(m.name); a.email = email; a.role = m.role === 'admin' ? 'admin' : 'guest'; a.seen = Date.now();
      const gift = a.gold | 0; if (gift) a.gold = 0;   // голда от админа выдаётся один раз при следующем заходе
      saveDb();
      return json(res, 200, { banned: !!a.banned || emailBanned(email), deleted: false, gold: gift });
    }
    if (url.startsWith('/api/admin/')) {
      if (String(m.code || '').toUpperCase() !== ADMIN_CODE) return json(res, 403, { error: 'Неверный код админа' });
      if (url === '/api/admin/list') return json(res, 200, { accounts: Object.values(db).filter(a => !a.deleted) });
      const a = db[clean(m.id)]; if (!a) return json(res, 404, { error: 'нет такого аккаунта' });
      if (url === '/api/admin/gold') { const n = Math.max(-10000000, Math.min(10000000, Math.trunc(Number(m.amount) || 0))); if (!n) return json(res, 400, { error: 'Нужно число' }); a.gold = (a.gold | 0) + n; saveDb(); return json(res, 200, { ok: true, pending: a.gold }); }
      if (url === '/api/admin/ban') { a.banned = !!m.banned; saveDb(); return json(res, 200, { ok: true }); }
      if (url === '/api/admin/delete') { a.deleted = true; a.name = a.name || ''; saveDb(); return json(res, 200, { ok: true }); }
    }
    json(res, 404, { error: 'not found' });
  });
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url.startsWith('/api/')) return api(req, res, url);
  if (url === '/health') { res.writeHead(200, CORS); return res.end('ok'); }
  if (url === '/' || url === '/index.html' || url === '/PELMENIIL.html') {
    return fs.readFile(path.join(__dirname, 'PELMENIIL.html'), (e, d) => {
      if (e) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Положи PELMENIIL.html рядом с server.js'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(d);
    });
  }
  res.writeHead(404); res.end('not found');
});

function frame(str, op = 1) {
  const p = Buffer.from(str), n = p.length;
  const h = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : null;
  if (!h) return null;
  return Buffer.concat([h, p]);
}
const send = (s, obj) => { if (s && !s.destroyed) { const f = frame(typeof obj === 'string' ? obj : JSON.stringify(obj)); if (f) s.write(f); } };
function drop(s) { try { s.end(frame('', 8)); } catch (e) {} setTimeout(() => { try { s.destroy(); } catch (e) {} }, 200); }

server.on('upgrade', (req, socket) => {
  const u = new URL(req.url, 'http://x'), code = (u.searchParams.get('room') || '').toUpperCase(), role = u.searchParams.get('role');
  const key = req.headers['sec-websocket-key'], size = Math.min(4, Math.max(2, parseInt(u.searchParams.get('size')) || 2));
  if (!key || !/^[A-Z0-9]{5}$/.test(code) || (role !== 'host' && role !== 'guest')) { socket.destroy(); return; }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
    crypto.createHash('sha1').update(key + GUID).digest('base64') + '\r\n\r\n');
  socket.setNoDelay(true);
  let room = rooms.get(code), myId = role === 'host' ? 'h' : '';
  if (role === 'host') {
    if (room && room.host && !room.host.destroyed) { send(socket, { t: '_err', why: 'Код уже занят' }); return drop(socket); }
    room = size > 2 ? { host: socket, guests: [], size, locked: false } : { host: socket, guest: null };
    rooms.set(code, room); send(socket, { t: '_wait' });
  } else {
    if (!room || !room.host || room.host.destroyed) { send(socket, { t: '_err', why: 'Комната не найдена. Проверь код.' }); return drop(socket); }
    if (room.size > 2) {
      room.guests = room.guests.filter(g => !g.s.destroyed);
      if (room.locked) { send(socket, { t: '_err', why: 'Матч уже идёт' }); return drop(socket); }
      if (room.guests.length >= room.size - 1) { send(socket, { t: '_err', why: 'Комната заполнена' }); return drop(socket); }
      myId = ['g1', 'g2', 'g3'].find(i => !room.guests.some(g => g.id === i));
      room.guests.push({ id: myId, s: socket }); send(socket, { t: '_ready', id: myId, size: room.size }); send(room.host, { t: '_join', id: myId });
    } else {
      if (room.guest && !room.guest.destroyed) { send(socket, { t: '_err', why: 'Комната занята' }); return drop(socket); }
      room.guest = socket; send(socket, { t: '_ready' }); send(room.host, { t: '_ready' });
    }
  }
  const other = () => { const r = rooms.get(code); return r ? (role === 'host' ? r.guest : r.host) : null; };
  const tag = text => '{"_f":"' + myId + '",' + text.slice(1);
  let buf = Buffer.alloc(0), alive = true;
  socket.on('data', d => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const op = buf[0] & 15, masked = buf[1] & 128; let len = buf[1] & 127, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = buf.readUInt32BE(6); off = 10; }
      if (len > 65536) return socket.destroy();
      const need = off + (masked ? 4 : 0) + len; if (buf.length < need) return;
      const mk = masked ? buf.subarray(off, off + 4) : null, pl = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
      if (mk) for (let i = 0; i < pl.length; i++) pl[i] ^= mk[i & 3];
      buf = buf.subarray(need);
      if (op === 8) return drop(socket);
      if (op === 9) { socket.write(Buffer.concat([Buffer.from([0x8a, pl.length]), pl])); continue; }
      if (op !== 1) continue;
      const text = pl.toString();
      if (text.startsWith('{"t":"_p"')) continue; // пульс от клиента
      const r0 = rooms.get(code);
      if (r0 && r0.size > 2) {
        if (role === 'host' && text.startsWith('{"t":"_lock"')) { r0.locked = true; continue; }
        if (role === 'host' && text.startsWith('{"t":"_kick"')) { let kid = ''; try { kid = JSON.parse(text).id; } catch (e) {} const g = r0.guests.find(x => x.id === kid); if (g) { r0.guests = r0.guests.filter(x => x !== g); drop(g.s); } continue; }
        const tagged = tag(text);
        if (role === 'host') r0.guests.forEach(g => send(g.s, tagged));
        else { send(r0.host, tagged); r0.guests.forEach(g => { if (g.s !== socket) send(g.s, tagged); }); }
        continue;
      }
      if (role === 'host' && text.startsWith('{"t":"_kick"')) { const r = rooms.get(code); if (r && r.guest) { const g = r.guest; r.guest = null; drop(g); } continue; }
      const o = other(); if (o) send(o, text);
    }
  });
  const gone = () => {
    if (!alive) return; alive = false;
    const r = rooms.get(code); if (!r) return;
    if (role === 'host' && r.host === socket) {
      if (r.size > 2) r.guests.forEach(g => { send(g.s, { t: '_err', why: 'Создатель комнаты вышел' }); drop(g.s); });
      else if (r.guest) { send(r.guest, { t: '_err', why: 'Создатель комнаты вышел' }); drop(r.guest); }
      rooms.delete(code);
    }
    else if (role === 'guest' && r.size > 2) {
      if (!r.guests.some(g => g.s === socket)) return;
      r.guests = r.guests.filter(g => g.s !== socket);
      send(r.host, { t: '_left', id: myId }); r.guests.forEach(g => send(g.s, { t: '_left', id: myId }));
      if (r.guests.length === 0 && r.locked) { /* остался только хост — комната будет закрыта им */ }
    }
    else if (role === 'guest' && r.guest === socket) { r.guest = null; send(r.host, { t: '_left' }); }
  };
  socket.on('close', gone); socket.on('error', gone);
});
setInterval(() => { for (const r of rooms.values()) for (const s of [r.host, r.guest, ...(r.guests || []).map(g => g.s)]) if (s && !s.destroyed) s.write(Buffer.from([0x89, 0])); }, 25000);
server.listen(PORT, () => console.log('PELMENIIL server: http://localhost:' + PORT));
