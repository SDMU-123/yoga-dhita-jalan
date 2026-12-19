// Akun, token paket, trip, undangan, dan isi trip (itinerary, biaya, menu, checklist, tempat).
// Trip dengan header x-trip dibuka lewat akun yang menjadi anggotanya.
// Tanpa x-trip = trip Bandung lama yang memakai APP_PASSCODE.
import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';

const ITEMS = 'jjb:trip:items';
const SEEDED = 'jjb:trip:seeded';
const KINDS = ['info', 'plan', 'cost', 'menu', 'place', 'alias', 'spot', 'meta', 'todo'];
const MAX_ITEMS = 3000, MAX_FAIL = 10, FAIL_WINDOW = 900;

function redisEnv() {
  const e = process.env;
  const pairs = [['KV_REST_API_URL', 'KV_REST_API_TOKEN'], ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']];
  for (const [u, t] of pairs) if (e[u] && e[t]) return { url: e[u], token: e[t] };
  // Integrasi Vercel dengan awalan khusus, mis. STORAGE_KV_REST_API_URL
  for (const k of Object.keys(e)) {
    const m = k.match(/^(.*)_REST(_API)?_URL$/);
    const tok = m && e[`${m[1]}_REST${m[2] || ''}_TOKEN`];
    if (tok && e[k]) return { url: e[k], token: tok };
  }
  return null;
}

async function redis(env, commands) {
  const r = await fetch(env.url.replace(/\/$/, '') + '/multi-exec', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands)
  });
  const data = await r.json();
  if (!r.ok || !Array.isArray(data)) throw new Error('redis');
  return data.map((x) => { if (x.error) throw new Error(x.error); return x.result; });
}

const hash = (s) => createHash('sha256').update(String(s || '')).digest();
const same = (a, b) => timingSafeEqual(hash(a), hash(b));
const scrypt = (pass, salt) => scryptSync(String(pass), salt, 32).toString('hex');
const tripKeys = (code) => ({ items: `jjb:t:${code}:items`, auth: `jjb:t:${code}:auth` });

// ───── Akun ─────
const SESSION_AGE = 90 * 86400, INVITE_AGE = 14 * 86400, MAX_TRIPS = 30, MAX_MEMBERS = 20;
const emailKey = (e) => hash(e).toString('hex');
const userKey = (ek) => `jjb:u:${ek}`, sessKey = (t) => `jjb:s:${hash(t).toString('hex')}`, myTrips = (uid) => `jjb:uid:${uid}:trips`, members = (code) => `jjb:t:${code}:members`;
const token = (n = 24) => randomBytes(n).toString('hex');
const ABC = 'abcdefghjkmnpqrstuvwxyz23456789', word = (n) => [...randomBytes(n)].map((b) => ABC[b % ABC.length]).join('');
const str = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const cookie = (res, t, age) => res.setHeader('Set-Cookie', `jjb_s=${t}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`);
const readCookie = (req) => (/(?:^|;\s*)jjb_s=([a-f0-9]{48})/.exec(req.headers.cookie || '') || [])[1] || '';
const ipOf = (req) => hash(String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x').toString('hex').slice(0, 16);

// ───── Paket & token ─────
const PAKET = { kecil: { name: 'Kecil', max: 5 }, sedang: { name: 'Sedang', max: 10 }, rombongan: { name: 'Rombongan', max: 20 } };
const AFTER_TRIP = 30 * 86400e3, PLAN_AGE = 365 * 86400e3, MAX_TOKENS = 2000;
const TOKENS = 'jjb:tokens', usedKey = (t) => `jjb:tokenpakai:${t}`, planKey = (code) => `jjb:t:${code}:paket`;
/** "libur 7k2m-…" → "LIBUR-7K2M-9QWE-RT5Y"; kosong bila bentuknya salah. */
function normToken(v) {
  const m = /^(?:LIBUR)?([A-Z2-9]{12})$/.exec(String(v || '').slice(0, 60).toUpperCase().replace(/[^A-Z0-9]/g, ''));
  return m ? 'LIBUR-' + m[1].match(/.{4}/g).join('-') : '';
}
const newToken = () => normToken([...Array(12)].map(() => ABC[randomInt(ABC.length)]).join(''));
async function readToken(env, raw) {
  const t = normToken(raw);
  if (!t) return null;
  const [v, used] = await redis(env, [['HGET', TOKENS, t], ['GET', usedKey(t)]]), d = v && parse(v);
  return d && PAKET[d.paket] ? { ...d, token: t, used: Boolean(used) } : null;
}
const tokenProblem = (t) => (!t ? 'Token tidak ditemukan. Cek lagi hurufnya.' : t.off ? 'Token ini sudah dibatalkan' : t.used ? 'Token ini sudah dipakai' : '');
/** Tandai token terpakai. Hanya satu permintaan yang bisa berhasil. */
async function claimToken(env, t, u, code) {
  const [ok] = await redis(env, [['SET', usedKey(t.token), JSON.stringify({ email: u.email, code, at: Date.now() }), 'NX']]);
  if (!ok) return false;
  // Dibatalkan admin tepat di saat yang sama? Token batal tetap tidak berlaku.
  const [v] = await redis(env, [['HGET', TOKENS, t.token]]);
  if (v && !parse(v).off) return true;
  await redis(env, [['DEL', usedKey(t.token)]]);
  return false;
}
/** Trip tanpa paket (akun bebas, trip lama) tetap memakai batas umum. */
function planState(plan, info) {
  if (!plan) return { paket: '', max: MAX_MEMBERS, until: 0, locked: false };
  const end = /^\d{4}-\d\d-\d\d$/.test((info && info.end) || '') ? Date.parse(info.end + 'T23:59:59+07:00') : NaN;
  const until = Math.min(Number.isFinite(end) ? end + AFTER_TRIP : Infinity, plan.at + PLAN_AGE);
  return { paket: plan.name, max: plan.max, until, locked: Boolean(plan.locked) || Date.now() > until };
}
const toPairs = (flat) => (Array.isArray(flat) ? flat.reduce((a, x, i) => (i % 2 ? a[a.length - 1].push(x) : a.push([x]), a), []) : Object.entries(flat || {}));

async function adminApi(env, req, res, body) {
  const u = await currentUser(env, req), act = req.query.admin;
  if (!u) return res.status(401).json({ error: 'Masuk dulu' });
  if (act === 'masuk' && req.method === 'POST') {
    const secret = process.env.ADMIN_CODE || '';
    if (secret.length < 10) return res.status(503).json({ error: 'ADMIN_CODE belum diisi di Vercel, atau kurang dari 10 karakter' });
    if (await tooMany(env, `jjb:admin:${u.id}`, 5, FAIL_WINDOW) || await tooMany(env, `jjb:admin:${ipOf(req)}`, MAX_FAIL, FAIL_WINDOW)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.' });
    if (!same(String(body.code || ''), secret)) return res.status(401).json({ error: 'Kode admin salah' });
    await redis(env, [['HSET', 'jjb:admins', u.id, hash('admin' + secret).toString('hex')], ['DEL', `jjb:admin:${u.id}`]]);
    return res.status(200).json({ ok: true });
  }
  if (!(await isAdmin(env, u))) return res.status(403).json({ error: 'Khusus admin' });
  if (act === 'daftar' && req.method === 'GET') {
    const [flat, free] = await redis(env, [['HGETALL', TOKENS], ['HGETALL', 'jjb:bebas']]);
    const list = toPairs(flat).map(([t, v]) => ({ ...parse(v), token: t })).sort((a, b) => b.at - a.at);
    const used = list.length ? await redis(env, list.map((t) => ['GET', usedKey(t.token)])) : [];
    return res.status(200).json({ paket: PAKET, tokens: list.map((t, i) => ({ ...t, used: used[i] ? { email: parse(used[i]).email, at: parse(used[i]).at } : null })), bebas: toPairs(free).map(([, email]) => email), mail: mailReady() });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Metode tidak didukung' });
  if (act === 'token') {
    const n = Math.floor(Number(body.jumlah) || 1);
    if (!Object.hasOwn(PAKET, String(body.paket))) return res.status(400).json({ error: 'Pilih paket' });
    if (n < 1 || n > 20) return res.status(400).json({ error: 'Jumlah token 1 sampai 20' });
    const [total] = await redis(env, [['HLEN', TOKENS]]);
    if (Number(total) + n > MAX_TOKENS) return res.status(400).json({ error: 'Daftar token sudah penuh' });
    const at = Date.now(), made = [...Array(n)].map(() => ({ token: newToken(), paket: body.paket, note: str(body.note, 80), at }));
    await redis(env, made.map(({ token: t, ...d }) => ['HSETNX', TOKENS, t, JSON.stringify(d)]));
    return res.status(200).json({ tokens: made });
  }
  if (act === 'batal') {
    const t = await readToken(env, body.token);
    if (!t || t.used) return res.status(400).json({ error: t ? 'Token ini sudah dipakai' : 'Token tidak ditemukan' });
    const { token: id, used: _, ...d } = t;
    await redis(env, [['HSET', TOKENS, id, JSON.stringify({ ...d, off: true })]]);
    return res.status(200).json({ ok: true });
  }
  if (act === 'bebas') {
    const email = str(body.email, 120).toLowerCase(), ek = emailKey(email), [raw] = await redis(env, [['GET', userKey(ek)]]);
    if (body.hapus) { if (raw) await redis(env, [['HDEL', 'jjb:bebas', parse(raw).id]]); return res.status(200).json({ ok: true }); }
    if (!raw) return res.status(404).json({ error: 'Email ini belum punya akun. Minta dia daftar dulu.' });
    await redis(env, [['HSET', 'jjb:bebas', parse(raw).id, email]]);
    return res.status(200).json({ ok: true });
  }
  return res.status(404).json({ error: 'Tidak dikenal' });
}
/** Admin gugur otomatis kalau ADMIN_CODE diganti. */
async function isAdmin(env, u) {
  const secret = process.env.ADMIN_CODE || '';
  if (secret.length < 10) return false;
  const [v] = await redis(env, [['HGET', 'jjb:admins', u.id]]);
  return Boolean(v) && same(v, hash('admin' + secret).toString('hex'));
}
async function isFree(env, u) {
  const [v] = await redis(env, [['HGET', 'jjb:bebas', u.id]]);
  return Boolean(v) || isAdmin(env, u);
}

// ───── Email (Resend, opsional) ─────
const mailReady = () => Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
const mailCodeKey = (ek) => `jjb:kode:${ek}`, mailTryKey = (ek) => `jjb:kodecoba:${ek}`;
async function sendMail(to, subject, text) {
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject, text }), signal: AbortSignal.timeout(8000) });
  if (!r.ok) { console.error('Resend', r.status, (await r.text()).slice(0, 200)); throw new Error('mail'); }
}

async function currentUser(env, req) {
  const t = readCookie(req);
  if (!t) return null;
  const [s] = await redis(env, [['GET', sessKey(t)]]);
  if (!s) return null;
  const [ek, v] = String(s).split('|'), [u] = await redis(env, [['GET', userKey(ek)]]);
  const user = u && parse(u);
  return user && String(user.v) === v ? { ...user, ek } : null;
}
async function openSession(env, res, user, ek) {
  const t = token();
  await redis(env, [['SET', sessKey(t), `${ek}|${user.v}`, 'EX', SESSION_AGE]]);
  cookie(res, t, SESSION_AGE);
}
/** Hitung percobaan; true bila sudah melewati batas. */
async function tooMany(env, key, max, sec) {
  const [n] = await redis(env, [['INCR', key], ['EXPIRE', key, sec]]);
  return Number(n) > max;
}
async function tripsOf(env, uid) {
  const [flat] = await redis(env, [['HGETALL', myTrips(uid)]]);
  const pairs = Array.isArray(flat) ? flat.reduce((a, x, i) => (i % 2 ? a[a.length - 1].push(x) : a.push([x]), a), []) : Object.entries(flat || {});
  if (!pairs.length) return [];
  const r = await redis(env, pairs.flatMap(([c]) => [['HGET', tripKeys(c).items, 'info'], ['HLEN', members(c)], ['GET', planKey(c)]]));
  return pairs.map(([code, role], i) => { const f = r[i * 3] ? parse(r[i * 3]) : {}, pl = planState(r[i * 3 + 2] ? parse(r[i * 3 + 2]) : null, f); return { paket: pl.paket, max: pl.max, until: pl.until, locked: pl.locked, code, role, name: f.name || 'Trip', city: f.city || '', start: f.start || '', end: f.end || '', members: Number(r[i * 3 + 1]) || 1 }; }).sort((a, b) => b.start.localeCompare(a.start));
}
async function removeTripAll(env, code) {
  const [flat, inv] = await redis(env, [['HKEYS', members(code)], ['GET', `jjb:t:${code}:inv`]]);
  await redis(env, [...(flat || []).map((uid) => ['HDEL', myTrips(uid), code]), ['DEL', tripKeys(code).items, tripKeys(code).auth, members(code), planKey(code), `jjb:t:${code}:inv`, ...(inv ? [`jjb:i:${inv}`] : [])]]);
}
/** Keluar dari trip. Bila pemilik yang keluar, kepemilikan pindah ke anggota lain; bila sendirian, trip dihapus. */
async function leaveTrip(env, code, uid) {
  const [flat] = await redis(env, [['HGETALL', members(code)]]);
  const list = Object.entries(Array.isArray(flat) ? Object.fromEntries(flat.reduce((a, x, i) => (i % 2 ? a[a.length - 1].push(x) : a.push([x]), a), [])) : flat || {}).map(([id, v]) => ({ id, ...parse(v) }));
  const me = list.find((m) => m.id === uid), rest = list.filter((m) => m.id !== uid);
  if (!me) return;
  if (!rest.length) return removeTripAll(env, code);
  const cmd = [['HDEL', members(code), uid], ['HDEL', myTrips(uid), code]];
  if (me.role === 'owner') cmd.push(['HSET', members(code), rest[0].id, JSON.stringify({ name: rest[0].name, role: 'owner' })], ['HSET', myTrips(rest[0].id), code, 'owner']);
  await redis(env, cmd);
}

async function accountApi(env, req, res, body) {
  const act = req.query.akun, ip = ipOf(req);
  const email = str(body.email, 120).toLowerCase(), pass = String(body.pass || ''), ek = emailKey(email);
  const pub = (u) => ({ id: u.id, name: u.name, email: u.email });
  if (act === 'saya' && req.method === 'GET') {
    const u = await currentUser(env, req);
    return u ? res.status(200).json({ user: pub(u), trips: await tripsOf(env, u.id), bebas: await isFree(env, u), admin: await isAdmin(env, u) }) : res.status(401).json({ error: 'Belum masuk' });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Metode tidak didukung' });
  if (act === 'daftar') {
    const name = str(body.name, 40);
    if (!name) return res.status(400).json({ error: 'Isi nama kamu' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'Alamat email belum benar' });
    if (pass.length < 8 || pass.length > 100) return res.status(400).json({ error: 'Sandi minimal 8 karakter' });
    if (await tooMany(env, `jjb:reg:${ip}`, 10, 3600)) return res.status(429).json({ error: 'Terlalu banyak pendaftaran. Coba lagi nanti.' });
    const salt = token(16), rec = `${word(4)}-${word(4)}-${word(4)}`;
    const u = { id: word(12), email, name, salt, h: scrypt(pass, salt), r: scrypt(rec, salt), v: 1, at: Date.now() };
    const [ok] = await redis(env, [['SET', userKey(ek), JSON.stringify(u), 'NX']]);
    if (!ok) return res.status(409).json({ error: 'Email ini sudah terdaftar. Coba masuk.' });
    await openSession(env, res, u, ek);
    return res.status(200).json({ user: pub(u), recovery: rec });
  }
  if (act === 'kirimkode') {
    if (!mailReady()) return res.status(503).json({ error: 'Pengiriman email belum aktif. Pakai kode pemulihan.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'Alamat email belum benar' });
    if (await tooMany(env, `jjb:kirim:${ip}`, 10, 3600) || await tooMany(env, `jjb:kirim:${ek}`, 3, 3600)) return res.status(429).json({ error: 'Kode sudah beberapa kali dikirim. Coba lagi 1 jam lagi.' });
    const [raw] = await redis(env, [['GET', userKey(ek)]]);
    if (raw) {
      const c = String(randomInt(1e6)).padStart(6, '0');
      await redis(env, [['SET', mailCodeKey(ek), hash(ek + c).toString('hex'), 'EX', 900], ['DEL', mailTryKey(ek)]]);
      try { await sendMail(email, 'Kode atur ulang sandi Our Little Getaway', `Halo ${parse(raw).name},\n\nKode untuk mengatur ulang sandimu: ${c}\n\nBerlaku 15 menit. Jangan berikan kode ini ke siapa pun. Kalau kamu tidak memintanya, abaikan email ini.`); }
      catch (_) { return res.status(502).json({ error: 'Email gagal dikirim. Coba lagi, atau pakai kode pemulihan.' }); }
    }
    return res.status(200).json({ ok: true });
  }
  if (act === 'masuk' || act === 'lupa') {
    const fk = `jjb:login:${ek}:${ip}`;
    if (await tooMany(env, fk, MAX_FAIL, FAIL_WINDOW)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.' });
    const [raw] = await redis(env, [['GET', userKey(ek)]]), u = raw && parse(raw), salt = u ? u.salt : 'tidak-ada';
    if (act === 'masuk') {
      const h = scrypt(pass, salt);
      if (!u || !same(h, u.h)) return res.status(401).json({ error: 'Email atau sandi salah' });
      await redis(env, [['DEL', fk]]);
      await openSession(env, res, u, ek);
      return res.status(200).json({ user: pub(u) });
    }
    if (pass.length < 8 || pass.length > 100) return res.status(400).json({ error: 'Sandi baru minimal 8 karakter' });
    const given = str(body.code, 40).toLowerCase(), digits = given.replace(/\s/g, '');
    let ok = false;
    if (/^\d{6}$/.test(digits)) {
      // Maksimal 5 tebakan per kode, dari mana pun asalnya
      if (await tooMany(env, mailTryKey(ek), 5, 900)) await redis(env, [['DEL', mailCodeKey(ek)]]);
      const [h] = await redis(env, [['GET', mailCodeKey(ek)]]);
      ok = Boolean(h) && same(h, hash(ek + digits).toString('hex'));
    }
    const r = scrypt(given, salt);
    if (!u || !(ok || same(r, u.r))) return res.status(401).json({ error: 'Email atau kode salah' });
    const ns = token(16), rec = `${word(4)}-${word(4)}-${word(4)}`, nu = { ...u, salt: ns, h: scrypt(pass, ns), r: scrypt(rec, ns), v: u.v + 1 };
    await redis(env, [['SET', userKey(ek), JSON.stringify(nu)], ['DEL', fk, mailCodeKey(ek), mailTryKey(ek)]]);
    await openSession(env, res, nu, ek);
    return res.status(200).json({ user: pub(nu), recovery: rec });
  }
  if (act === 'keluar') {
    const t = readCookie(req);
    if (t) await redis(env, [['DEL', sessKey(t)]]);
    cookie(res, '', 0);
    return res.status(200).json({ ok: true });
  }
  const u = await currentUser(env, req);
  if (!u) return res.status(401).json({ error: 'Masuk dulu' });
  if (act === 'hapus') {
    if (await tooMany(env, `jjb:login:${u.ek}:${ip}`, MAX_FAIL, FAIL_WINDOW)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.' });
    if (!same(scrypt(pass, u.salt), u.h)) return res.status(401).json({ error: 'Sandi salah' });
    for (const t of await tripsOf(env, u.id)) await leaveTrip(env, t.code, u.id);
    await redis(env, [['HDEL', 'jjb:bebas', u.id], ['HDEL', 'jjb:admins', u.id], ['DEL', userKey(u.ek), myTrips(u.id), sessKey(readCookie(req))]]);
    cookie(res, '', 0);
    return res.status(200).json({ ok: true });
  }
  return res.status(404).json({ error: 'Tidak dikenal' });
}

async function inviteInfo(env, raw) {
  const inv = /^[a-f0-9]{32}$/.test(raw || '') ? raw : '';
  if (!inv) return null;
  const [code] = await redis(env, [['GET', `jjb:i:${inv}`]]);
  if (!code) return null;
  const [info, n] = await redis(env, [['HGET', tripKeys(code).items, 'info'], ['HLEN', members(code)]]);
  return info ? { code, info: parse(info), n: Number(n) } : null;
}

/** Baca link pendek Google Maps. Hanya alamat Google yang diikuti. */
const MAPS_HOST = /^(maps\.app\.goo\.gl|goo\.gl|(www\.|maps\.|consent\.)?google\.(com|co\.id))$/;
async function resolveMaps(raw) {
  let url = String(raw || '');
  for (let i = 0; i < 6; i++) {
    let u;
    try { u = new URL(url); } catch (_) { return null; }
    if (u.protocol !== 'https:' || u.port || !MAPS_HOST.test(u.hostname)) return null;
    if (u.hostname.startsWith('consent.')) { url = u.searchParams.get('continue') || ''; continue; }
    const text = (() => { try { return decodeURIComponent(url); } catch (_) { return url; } })();
    const m = text.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) || text.match(/[?&](?:q|query|ll)=(-?\d+\.\d+),(-?\d+\.\d+)/) || text.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
    const n = text.match(/\/maps\/place\/([^/@?]+)/), q = u.searchParams.get('q');
    const name = n ? n[1].replace(/\+/g, ' ') : q && !/^-?\d/.test(q) ? q.split(',')[0] : '';
    if (m || name) return { lat: m ? +m[1] : null, lng: m ? +m[2] : null, name, address: '' };
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    const next = r.headers.get('location');
    if (!next) return null;
    url = new URL(next, url).href;
  }
  return null;
}

function cleanItem(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  if (!/^[a-z0-9-]{1,60}$/i.test(x.id || '') || !KINDS.includes(x.kind)) return null;
  if (JSON.stringify(x).length > 4000) return null;
  return { ...x, updatedAt: Date.now() };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const env = redisEnv();
  if (!env) return res.status(503).json({ error: 'db_missing' });
  const owner = process.env.APP_PASSCODE;
  const code = String(req.headers['x-trip'] || ''), given = String(req.headers['x-passcode'] || '');
  const main = !code, K = main ? { items: ITEMS } : tripKeys(code);

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    if (req.query.fitur) return res.status(200).json({ mail: mailReady(), tiles: process.env.MAP_TILES_URL || '', credit: process.env.MAP_CREDIT || '', kontak: process.env.CONTACT_WA || '' });
    if (req.query.akun) return await accountApi(env, req, res, body);
    if (req.query.admin) return await adminApi(env, req, res, body);
    if (req.method === 'POST' && req.query.cektoken) {
      if (await tooMany(env, `jjb:cek:${ipOf(req)}`, 30, FAIL_WINDOW)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.' });
      const t = await readToken(env, body.token), p = tokenProblem(t);
      return p ? res.status(400).json({ error: p }) : res.status(200).json({ paket: PAKET[t.paket].name, max: PAKET[t.paket].max });
    }

    // Undangan: nama trip boleh dilihat siapa pun yang memegang linknya
    if (req.query.undangan) {
      const i = await inviteInfo(env, req.query.undangan);
      return i ? res.status(200).json({ name: i.info.name, city: i.info.city || '', start: i.info.start || '', end: i.info.end || '' }) : res.status(404).json({ error: 'Undangan ini sudah tidak berlaku' });
    }
    if (req.method === 'POST' && req.query.gabung) {
      const u = await currentUser(env, req);
      if (!u) return res.status(401).json({ error: 'Masuk dulu' });
      const i = await inviteInfo(env, req.query.gabung);
      if (!i) return res.status(404).json({ error: 'Undangan ini sudah tidak berlaku' });
      const [already] = await redis(env, [['HGET', members(i.code), u.id]]);
      if (!already) {
        const [pv] = await redis(env, [['GET', planKey(i.code)]]), max = pv ? parse(pv).max : MAX_MEMBERS, full = `Trip ini sudah penuh (paket ${max} orang). Minta pembuat trip menaikkan paketnya.`;
        if (i.n >= max) return res.status(400).json({ error: full });
        // Masukkan dulu lalu hitung, supaya dua orang yang bergabung bersamaan tidak melewati kuota
        const [, count] = await redis(env, [['HSET', members(i.code), u.id, JSON.stringify({ name: u.name, role: 'member' })], ['HLEN', members(i.code)]]);
        if (Number(count) > max) { await redis(env, [['HDEL', members(i.code), u.id]]); return res.status(400).json({ error: full }); }
        const people = Array.isArray(i.info.people) ? i.info.people : [], first = u.name.split(' ')[0];
        const info = people.some((p) => String(p).toLowerCase() === first.toLowerCase()) ? i.info : { ...i.info, people: [...people, first], updatedAt: Date.now() };
        await redis(env, [['HSET', myTrips(u.id), i.code, 'member'], ['HSET', tripKeys(i.code).items, 'info', JSON.stringify(info)]]);
      }
      return res.status(200).json({ code: i.code, name: i.info.name });
    }
    if (req.method === 'POST' && req.query.buat) {
      const u = await currentUser(env, req);
      if (!u) return res.status(401).json({ error: 'Masuk dulu' });
      const info = cleanItem({ ...body.info, id: 'info', kind: 'info' });
      if (!info || !str(info.name, 60)) return res.status(400).json({ error: 'Isi nama trip' });
      info.name = str(info.name, 60);
      const [n] = await redis(env, [['HLEN', myTrips(u.id)]]);
      if (Number(n) >= MAX_TRIPS) return res.status(400).json({ error: 'Batas jumlah trip sudah tercapai' });
      // Pindahan dari trip Bandung lama: isi disalin, yang lama tidak diubah
      let copy = [];
      if (body.dariLama) {
        if (await tooMany(env, `jjb:fail:utama:${ipOf(req)}`, MAX_FAIL, FAIL_WINDOW)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.' });
        if (!owner || !same(given, owner)) return res.status(401).json({ error: 'Kode sandi trip lama salah' });
        const [flat] = await redis(env, [['HGETALL', ITEMS]]);
        copy = (Array.isArray(flat) ? flat.filter((_, i) => i % 2) : Object.values(flat || {})).map(parse).filter((x) => !['info', 'place'].includes(x.kind));
      }
      const neu = word(10), k = tripKeys(neu);
      let plan = null;
      if (!body.dariLama && !(await isFree(env, u))) {
        if (!str(body.token, 60)) return res.status(402).json({ error: 'Masukkan token paketmu dulu' });
        if (await tooMany(env, `jjb:cek:${ipOf(req)}`, 30, FAIL_WINDOW)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.' });
        if (!/^\d{4}-\d\d-\d\d$/.test(info.start || '') || !/^\d{4}-\d\d-\d\d$/.test(info.end || '') || info.end < info.start) return res.status(400).json({ error: 'Tanggal trip belum benar' });
        plan = { ...PAKET.kecil, at: Date.now() };
        if (planState(plan, info).locked) return res.status(400).json({ error: 'Tanggal trip ini sudah lama lewat. Token belum terpakai, ganti dulu tanggalnya.' });
        const t = await readToken(env, body.token), p = tokenProblem(t);
        if (p) return res.status(400).json({ error: p });
        if (!(await claimToken(env, t, u, neu))) return res.status(400).json({ error: 'Token ini sudah dipakai' });
        plan = { ...PAKET[t.paket], tokens: [t.token], at: Date.now() };
      }
      try { await redis(env, [...(plan ? [['SET', planKey(neu), JSON.stringify(plan)]] : []), ['HSET', k.items, 'info', JSON.stringify(info)], ...copy.map((x) => ['HSET', k.items, x.id, JSON.stringify(x)]), ['HSET', members(neu), u.id, JSON.stringify({ name: u.name, role: 'owner' })], ['HSET', myTrips(u.id), neu, 'owner']]); }
      catch (e) { if (plan) await redis(env, [['DEL', usedKey(plan.tokens[0])]]).catch(() => {}); throw e; }
      return res.status(200).json({ code: neu });
    }

    if (code && !/^[a-z0-9]{10}$/.test(code)) return res.status(401).json({ error: 'Trip tidak ditemukan' });
    let role = '', user = null, plan = null, state = planState(null);
    if (main) {
      if (!owner) return res.status(503).json({ error: 'passcode_missing' });
      const failKey = `jjb:fail:utama:${ipOf(req)}`, [fails] = await redis(env, [['GET', failKey]]);
      if (Number(fails) >= MAX_FAIL) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.' });
      if (!same(given, owner)) {
        if (given) await redis(env, [['INCR', failKey], ['EXPIRE', failKey, FAIL_WINDOW]]);
        return res.status(401).json({ error: 'Kode sandi salah' });
      }
    } else {
      user = await currentUser(env, req);
      if (!user) return res.status(401).json({ error: 'Masuk dulu' });
      const [m] = await redis(env, [['HGET', members(code), user.id]]);
      if (!m) return res.status(403).json({ error: 'Kamu bukan anggota trip ini' });
      role = parse(m).role;
      const [pv, inf] = await redis(env, [['GET', planKey(code)], ['HGET', K.items, 'info']]);
      plan = pv ? parse(pv) : null; state = planState(plan, inf ? parse(inf) : null);
      if (state.locked && !plan.locked) { plan.locked = true; await redis(env, [['SET', planKey(code), JSON.stringify(plan)]]); }
    }

    if (!main && req.method === 'POST' && req.query.naikpaket) {
      if (role !== 'owner') return res.status(403).json({ error: 'Hanya pembuat trip yang bisa menaikkan paket' });
      if (!plan) return res.status(400).json({ error: 'Trip ini tidak memakai paket' });
      if (state.locked) return res.status(400).json({ error: 'Trip ini sudah selesai dan hanya bisa dibaca' });
      if (await tooMany(env, `jjb:cek:${ipOf(req)}`, 30, FAIL_WINDOW)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.' });
      const t = await readToken(env, body.token), p = tokenProblem(t);
      if (p) return res.status(400).json({ error: p });
      if (PAKET[t.paket].max <= plan.max) return res.status(400).json({ error: `Token ini untuk ${PAKET[t.paket].max} orang, tidak lebih besar dari paketmu sekarang. Tokennya belum terpakai.` });
      if (!(await claimToken(env, t, user, code))) return res.status(400).json({ error: 'Token ini sudah dipakai' });
      const up = { ...plan, ...PAKET[t.paket], tokens: [...(plan.tokens || []), t.token] };
      try { await redis(env, [['SET', planKey(code), JSON.stringify(up)]]); }
      catch (e) { await redis(env, [['DEL', usedKey(t.token)]]).catch(() => {}); throw e; }
      return res.status(200).json({ paket: up.name, max: up.max });
    }
    // Trip yang masa ubahnya habis tetap bisa dibaca, dihapus, atau ditinggalkan
    if (state.locked && ((req.method === 'POST') || (req.method === 'DELETE' && req.query.ids))) return res.status(423).json({ error: 'Trip ini sudah selesai dan hanya bisa dibaca' });

    if (!main && req.method === 'GET' && req.query.anggota) {
      const [flat] = await redis(env, [['HGETALL', members(code)]]);
      const pairs = Array.isArray(flat) ? flat.reduce((a, x, i) => (i % 2 ? a[a.length - 1].push(x) : a.push([x]), a), []) : Object.entries(flat || {});
      return res.status(200).json({ role, paket: state.paket, max: state.max, members: pairs.map(([id, v]) => ({ id, me: id === user.id, ...parse(v) })) });
    }
    if (!main && req.method === 'POST' && req.query.undang) {
      const ik = `jjb:t:${code}:inv`;
      let [inv] = await redis(env, [['GET', ik]]);
      if (inv && req.query.undang === 'baru') { await redis(env, [['DEL', `jjb:i:${inv}`]]); inv = ''; }
      inv = inv || token(16);
      await redis(env, [['SET', ik, inv, 'EX', INVITE_AGE], ['SET', `jjb:i:${inv}`, code, 'EX', INVITE_AGE]]);
      return res.status(200).json({ token: inv });
    }
    if (!main && req.method === 'DELETE' && req.query.anggota) {
      const who = req.query.anggota === 'saya' ? user.id : String(req.query.anggota);
      if (who !== user.id && role !== 'owner') return res.status(403).json({ error: 'Hanya pembuat trip yang bisa mengeluarkan anggota' });
      const [count] = await redis(env, [['HLEN', members(code)]]);
      if (who === user.id && Number(count) <= 1) return res.status(400).json({ error: 'Kamu satu-satunya anggota. Pakai Hapus trip kalau memang mau menghapusnya.' });
      await leaveTrip(env, code, who);
      // Link undangan lama dimatikan supaya yang dikeluarkan tidak bisa masuk lagi
      if (who !== user.id) { const [inv] = await redis(env, [['GET', `jjb:t:${code}:inv`]]); if (inv) await redis(env, [['DEL', `jjb:i:${inv}`, `jjb:t:${code}:inv`]]); }
      return res.status(200).json({ ok: true });
    }

    if (req.method === 'GET' && req.query.resolve) {
      const d = await resolveMaps(req.query.resolve).catch(() => null);
      return d ? res.status(200).json(d) : res.status(422).json({ error: 'Link tidak bisa dibaca' });
    }
    if (req.method === 'GET') {
      let flat;
      if (main) {
        let seeded;
        [seeded, flat] = await redis(env, [['GET', SEEDED], ['HGETALL', ITEMS]]);
        if (!seeded) {
          // Pertama kali dibuka: isi dari data Excel. Sekali saja.
          await redis(env, [...SEED.map((i) => ['HSETNX', ITEMS, i.id, JSON.stringify(i)]), ['SET', SEEDED, '1']]);
          [flat] = await redis(env, [['HGETALL', ITEMS]]);
        }
      } else [flat] = await redis(env, [['HGETALL', K.items]]);
      const values = Array.isArray(flat) ? flat.filter((_, i) => i % 2 === 1) : Object.values(flat || {});
      return res.status(200).json({ items: values.map((v) => (typeof v === 'string' ? JSON.parse(v) : v)), ...(main ? {} : { paket: { name: state.paket, max: state.max, until: state.until, locked: state.locked } }) });
    }
    if (req.method === 'POST') {
      const list = (Array.isArray(body.items) ? body.items : []).map(cleanItem);
      if (!list.length || list.length > 50 || list.includes(null)) return res.status(400).json({ error: 'Data tidak valid' });
      const [n] = await redis(env, [['HLEN', K.items]]);
      if (Number(n) + list.length > MAX_ITEMS) return res.status(400).json({ error: 'Trip ini sudah penuh' });
      await redis(env, list.map((i) => ['HSET', K.items, i.id, JSON.stringify(i)]));
      return res.status(200).json({ items: list });
    }
    if (req.method === 'DELETE' && req.query.trip) {
      if (role !== 'owner') return res.status(403).json({ error: 'Hanya pembuat trip yang bisa menghapusnya' });
      await removeTripAll(env, code);
      return res.status(200).json({ ok: true });
    }
    if (req.method === 'DELETE') {
      const ids = String(req.query.ids || '').split(',').filter((i) => i && i !== 'info').slice(0, 50);
      if (!ids.length) return res.status(400).json({ error: 'ids kosong' });
      await redis(env, [['HDEL', K.items, ...ids]]);
      return res.status(200).json({ ok: true });
    }
    return res.status(405).json({ error: 'Metode tidak didukung' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Database bermasalah, coba lagi' });
  }
}

// Data awal dari BANDUNG_Travel_Planner_Upgrade_1.xlsx
const SEED = [
  {"id": "info", "kind": "info", "name": "Bandung", "start": "2027-01-03", "end": "2027-01-08", "budget": 5000000, "people": ["Yoga", "Dhita"]},
  {"id": "m-01", "kind": "menu", "costId": "c-03", "name": "Asahi", "who": "Dhita", "qty": 1, "price": 75000, "note": "", "order": 10},
  {"id": "m-02", "kind": "menu", "costId": "c-03", "name": "Apple Midori", "who": "Yoga", "qty": 1, "price": 38000, "note": "", "order": 20},
  {"id": "m-03", "kind": "menu", "costId": "c-03", "name": "Orenji Chamomile", "who": "Dhita", "qty": 1, "price": 38000, "note": "", "order": 30},
  {"id": "m-04", "kind": "menu", "costId": "c-03", "name": "Warabi Mochi", "who": "Bersama", "qty": 1, "price": 38000, "note": "", "order": 40},
  {"id": "m-05", "kind": "menu", "costId": "c-03", "name": "Jo", "who": "Dhita", "qty": 1, "price": 89000, "note": "", "order": 50},
  {"id": "m-06", "kind": "menu", "costId": "c-03", "name": "Nami", "who": "Yoga", "qty": 1, "price": 68000, "note": "", "order": 60},
  {"id": "m-07", "kind": "menu", "costId": "c-03", "name": "Chicken Nanban", "who": "Bersama", "qty": 1, "price": 31000, "note": "", "order": 70},
  {"id": "m-08", "kind": "menu", "costId": "c-04", "name": "Bebek Goreng Paha", "who": "Dhita", "qty": 1, "price": 26000, "note": "", "order": 80},
  {"id": "m-09", "kind": "menu", "costId": "c-04", "name": "Ayam Goreng Paha", "who": "Yoga", "qty": 1, "price": 15000, "note": "", "order": 90},
  {"id": "m-10", "kind": "menu", "costId": "c-04", "name": "Nasi Putih", "who": "Bersama", "qty": 2, "price": 4000, "note": "", "order": 100},
  {"id": "m-11", "kind": "menu", "costId": "c-04", "name": "Sate Kulit", "who": "Bersama", "qty": 6, "price": 3000, "note": "", "order": 110},
  {"id": "m-12", "kind": "menu", "costId": "c-04", "name": "Air Mineral", "who": "Bersama", "qty": 2, "price": 4000, "note": "", "order": 120},
  {"id": "m-13", "kind": "menu", "costId": "c-10", "name": "Bolu Pisang Keju (Butter Straberry)", "who": "Yoga", "qty": 1, "price": 25000, "note": "", "order": 130},
  {"id": "m-14", "kind": "menu", "costId": "c-10", "name": "Bolu Pisang Strawberry (Butter Strawberry)", "who": "Dhita", "qty": 1, "price": 25000, "note": "", "order": 140},
  {"id": "m-15", "kind": "menu", "costId": "c-10", "name": "Bolu Pisang Kacang (Butter Vanilla)", "who": "Dhita", "qty": 1, "price": 25000, "note": "", "order": 150},
  {"id": "m-16", "kind": "menu", "costId": "c-10", "name": "Cincau", "who": "Yoga", "qty": 1, "price": 25000, "note": "", "order": 160},
  {"id": "m-17", "kind": "menu", "costId": "c-10", "name": "Ice Americano", "who": "Dhita", "qty": 1, "price": 25000, "note": "", "order": 170},
  {"id": "m-18", "kind": "menu", "costId": "c-11", "name": "Sashimi", "who": "Bersama", "qty": 1, "price": 79000, "note": "", "order": 180},
  {"id": "m-19", "kind": "menu", "costId": "c-11", "name": "Salmon Cream Cheese Roll", "who": "Bersama", "qty": 1, "price": 149000, "note": "", "order": 190},
  {"id": "m-20", "kind": "menu", "costId": "c-11", "name": "Salmon Aburi Mustard", "who": "Bersama", "qty": 1, "price": 89000, "note": "", "order": 200},
  {"id": "m-21", "kind": "menu", "costId": "c-11", "name": "Salmon Inari", "who": "Bersama", "qty": 1, "price": 89000, "note": "", "order": 210},
  {"id": "m-22", "kind": "menu", "costId": "c-11", "name": "Salmon Bomb", "who": "Bersama", "qty": 1, "price": 89000, "note": "", "order": 220},
  {"id": "m-23", "kind": "menu", "costId": "c-11", "name": "Ocha", "who": "Bersama", "qty": 2, "price": 7000, "note": "", "order": 230},
  {"id": "m-24", "kind": "menu", "costId": "c-12", "name": "Paket 27000", "who": "Bersama", "qty": 2, "price": 27000, "note": "", "order": 240},
  {"id": "m-25", "kind": "menu", "costId": "c-12", "name": "Lumpia Kulit Tahu", "who": "Bersama", "qty": 1, "price": 19500, "note": "", "order": 250},
  {"id": "m-26", "kind": "menu", "costId": "c-12", "name": "Dimsum Keju", "who": "Bersama", "qty": 1, "price": 21000, "note": "", "order": 260},
  {"id": "m-27", "kind": "menu", "costId": "c-14", "name": "Banana Mango Milk Cream", "who": "Bersama", "qty": 1, "price": 28000, "note": "", "order": 270},
  {"id": "m-28", "kind": "menu", "costId": "c-14", "name": "Mix Berries Tres Leches", "who": "Bersama", "qty": 1, "price": 35000, "note": "", "order": 280},
  {"id": "m-29", "kind": "menu", "costId": "c-14", "name": "Smoked Beef and Cheese Sourdough", "who": "Bersama", "qty": 1, "price": 58000, "note": "", "order": 290},
  {"id": "m-30", "kind": "menu", "costId": "c-14", "name": "Korean Milk Strawberry", "who": "Bersama", "qty": 1, "price": 28000, "note": "", "order": 300},
  {"id": "m-31", "kind": "menu", "costId": "c-14", "name": "Fruit Bowl", "who": "Bersama", "qty": 1, "price": 30000, "note": "", "order": 310},
  {"id": "m-32", "kind": "menu", "costId": "c-13", "name": "Kornet Kuah Warisan", "who": "Bersama", "qty": 1, "price": 31000, "note": "", "order": 320},
  {"id": "m-33", "kind": "menu", "costId": "c-13", "name": "Kornet Kuah Susu", "who": "Bersama", "qty": 1, "price": 33000, "note": "", "order": 330},
  {"id": "m-34", "kind": "menu", "costId": "c-13", "name": "Perkedel Satuan", "who": "Bersama", "qty": 1, "price": 6000, "note": "", "order": 340},
  {"id": "m-35", "kind": "menu", "costId": "c-13", "name": "Sate Ayam Bersama", "who": "Bersama", "qty": 1, "price": 18000, "note": "", "order": 350},
  {"id": "m-36", "kind": "menu", "costId": "c-13", "name": "Sate Kulit Bersama", "who": "Bersama", "qty": 1, "price": 12000, "note": "", "order": 360},
  {"id": "m-37", "kind": "menu", "costId": "c-20", "name": "Sate Cabe Hijau 1/2 Lusin", "who": "Bersama", "qty": 1, "price": 85455, "note": "", "order": 370},
  {"id": "m-38", "kind": "menu", "costId": "c-20", "name": "Buntut Bakar Maranggi", "who": "Bersama", "qty": 1, "price": 63637, "note": "", "order": 380},
  {"id": "m-39", "kind": "menu", "costId": "c-20", "name": "Nasi Putih", "who": "Bersama", "qty": 2, "price": 7727, "note": "", "order": 390},
  {"id": "m-40", "kind": "menu", "costId": "c-20", "name": "Kerupuk", "who": "Bersama", "qty": 1, "price": 3636, "note": "", "order": 400},
  {"id": "m-41", "kind": "menu", "costId": "c-21", "name": "Es Duren", "who": "Bersama", "qty": 1, "price": 25000, "note": "", "order": 410},
  {"id": "m-42", "kind": "menu", "costId": "c-22", "name": "Nasi Putih Organik", "who": "Bersama", "qty": 1, "price": 10000, "note": "", "order": 420},
  {"id": "m-43", "kind": "menu", "costId": "c-22", "name": "Kulit Goreng", "who": "Bersama", "qty": 1, "price": 18000, "note": "", "order": 430},
  {"id": "m-44", "kind": "menu", "costId": "c-22", "name": "Ayam Goreng", "who": "Bersama", "qty": 1, "price": 50000, "note": "", "order": 440},
  {"id": "m-45", "kind": "menu", "costId": "c-22", "name": "Perkedel Kentang", "who": "Bersama", "qty": 1, "price": 12000, "note": "", "order": 450},
  {"id": "m-46", "kind": "menu", "costId": "c-22", "name": "Terong Raos Abah", "who": "Bersama", "qty": 1, "price": 23000, "note": "", "order": 460},
  {"id": "m-47", "kind": "menu", "costId": "c-22", "name": "Jukut Goreng", "who": "Bersama", "qty": 1, "price": 12000, "note": "", "order": 470},
  {"id": "m-48", "kind": "menu", "costId": "c-22", "name": "Tumis Genjer", "who": "Bersama", "qty": 1, "price": 19000, "note": "", "order": 480},
  {"id": "m-49", "kind": "menu", "costId": "c-26", "name": "Dry Burtok Komplit", "who": "Bersama", "qty": 2, "price": 35000, "note": "", "order": 490},
  {"id": "m-50", "kind": "menu", "costId": "c-22", "name": "Telor Pitan", "who": "Bersama", "qty": 1, "price": 10000, "note": "Di Excel tercatat untuk 7 Januari", "order": 500},
  {"id": "m-51", "kind": "menu", "costId": "c-22", "name": "Telor Asin", "who": "Bersama", "qty": 1, "price": 8000, "note": "Di Excel tercatat untuk 7 Januari", "order": 510},
  {"id": "m-52", "kind": "menu", "costId": "c-22", "name": "Saikoro", "who": "Bersama", "qty": 1, "price": 15000, "note": "Di Excel tercatat untuk 7 Januari", "order": 520},
  {"id": "m-53", "kind": "menu", "costId": "c-29", "name": "Double Cheese Burger", "who": "Bersama", "qty": 1, "price": 85000, "note": "", "order": 530},
  {"id": "m-54", "kind": "menu", "costId": "c-29", "name": "Truffle Mushroom Burger", "who": "Bersama", "qty": 1, "price": 85000, "note": "", "order": 540},
  {"id": "m-55", "kind": "menu", "costId": "c-29", "name": "BBQ Chicken Wings (3)", "who": "Bersama", "qty": 1, "price": 45000, "note": "", "order": 550},
  {"id": "m-56", "kind": "menu", "costId": "c-30", "name": "Pudding Tahu Saus Mangga", "who": "Bersama", "qty": 1, "price": 29000, "note": "", "order": 560},
  {"id": "m-57", "kind": "menu", "costId": "c-30", "name": "Tahu Goreng Ayam Udang", "who": "Bersama", "qty": 2, "price": 25000, "note": "", "order": 570},
  {"id": "m-58", "kind": "menu", "costId": "c-30", "name": "Tahu Kukus Ayam Cincang", "who": "Bersama", "qty": 1, "price": 25000, "note": "", "order": 580},
  {"id": "m-59", "kind": "menu", "costId": "c-31", "name": "Bakso Goreng Frozen", "who": "Bersama", "qty": 2, "price": 140000, "note": "", "order": 590},
  {"id": "m-60", "kind": "menu", "costId": "c-31", "name": "Bakso Goreng 5", "who": "Bersama", "qty": 1, "price": 65000, "note": "", "order": 600},
  {"id": "p-01", "kind": "plan", "date": "2027-01-03", "start": "09:00", "end": "10:00", "title": "Berangkat ke stasiun", "place": "Stasiun Jatinegara", "placeId": "", "fromId": "", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-01", "order": 10},
  {"id": "p-02", "kind": "plan", "date": "2027-01-03", "start": "10:00", "end": "13:37", "title": "Perjalanan kereta", "place": "St. Jatinegara → St. Bandung", "placeId": "ka-bandung", "fromId": "", "transport": "Kereta", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-02", "order": 20},
  {"id": "p-03", "kind": "plan", "date": "2027-01-03", "start": "13:37", "end": "14:00", "title": "Perjalanan ke Mannaka", "place": "St. Bandung → Mannaka", "placeId": "mannaka", "fromId": "ka-bandung", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-06", "order": 30},
  {"id": "p-04", "kind": "plan", "date": "2027-01-03", "start": "14:00", "end": "15:30", "title": "Makan Siang di Mannaka", "place": "Mannaka", "placeId": "mannaka", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Makan", "costId": "c-03", "order": 40},
  {"id": "p-05", "kind": "plan", "date": "2027-01-03", "start": "15:30", "end": "16:00", "title": "Perjalanan ke Hotel", "place": "Mannaka → Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "mannaka", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-07", "order": 50},
  {"id": "p-06", "kind": "plan", "date": "2027-01-03", "start": "16:00", "end": "16:05", "title": "Check-in hotel", "place": "Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Akomodasi", "costId": "c-05", "order": 60},
  {"id": "p-07", "kind": "plan", "date": "2027-01-03", "start": "16:05", "end": "19:30", "title": "Free Time", "place": "Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 70},
  {"id": "p-08", "kind": "plan", "date": "2027-01-03", "start": "", "end": "", "title": "Perjalanan ke Ali Borme", "place": "Hotel Amaroossa → Ali Borme", "placeId": "bebek-ali-borme", "fromId": "h-amaroossa", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-08", "order": 80},
  {"id": "p-09", "kind": "plan", "date": "2027-01-03", "start": "19:30", "end": "22:00", "title": "Makan Malam di Ali Borme", "place": "Ali Borme", "placeId": "bebek-ali-borme", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Makan", "costId": "c-04", "order": 90},
  {"id": "p-10", "kind": "plan", "date": "2027-01-03", "start": "", "end": "", "title": "Kembali ke Hotel", "place": "Ali Borme → Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "bebek-ali-borme", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-09", "order": 100},
  {"id": "p-11", "kind": "plan", "date": "2027-01-03", "start": "22:05", "end": "00:00", "title": "Free Time dan Istirahat", "place": "Istirahat di Hotel", "placeId": "h-amaroossa", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 110},
  {"id": "p-12", "kind": "plan", "date": "2027-01-04", "start": "07:00", "end": "07:30", "title": "Jalan ke Tji Laki", "place": "Hotel Amaroossa → Tji Laki", "placeId": "tji-laki-9", "fromId": "h-amaroossa", "transport": "Jalan", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "", "order": 120},
  {"id": "p-13", "kind": "plan", "date": "2027-01-04", "start": "07:30", "end": "09:00", "title": "Sarapan di Tji Laki", "place": "Tji Laki", "placeId": "tji-laki-9", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Makan", "costId": "c-10", "order": 130},
  {"id": "p-14", "kind": "plan", "date": "2027-01-04", "start": "09:00", "end": "09:30", "title": "Jalan ke Hotel", "place": "Tji Laki → Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "tji-laki-9", "transport": "Jalan", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "", "order": 140},
  {"id": "p-15", "kind": "plan", "date": "2027-01-04", "start": "09:30", "end": "16:00", "title": "Free Time", "place": "Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 150},
  {"id": "p-16", "kind": "plan", "date": "2027-01-04", "start": "16:00", "end": "18:00", "title": "Makan di Makio", "place": "Makio", "placeId": "makio-sushi", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Makan", "costId": "c-11", "order": 160},
  {"id": "p-17", "kind": "plan", "date": "2027-01-04", "start": "18:30", "end": "19:00", "title": "Jalan ke Hotel", "place": "Makio → Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "makio-sushi", "transport": "Jalan", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "", "order": 170},
  {"id": "p-18", "kind": "plan", "date": "2027-01-04", "start": "19:00", "end": "00:00", "title": "Free Time dan Istirahat", "place": "Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 180},
  {"id": "p-19", "kind": "plan", "date": "2027-01-05", "start": "", "end": "", "title": "Perjalanan ke Hidden Farm", "place": "Hotel Amaroossa → Hidden Farm", "placeId": "hidden-farm", "fromId": "h-amaroossa", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-15", "order": 190},
  {"id": "p-20", "kind": "plan", "date": "2027-01-05", "start": "07:00", "end": "10:00", "title": "Sarapan di Hidden Farm", "place": "Hidden Farm", "placeId": "hidden-farm", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Makan", "costId": "c-14", "order": 200},
  {"id": "p-21", "kind": "plan", "date": "2027-01-05", "start": "", "end": "", "title": "Perjalanan Kembali ke Hotel", "place": "Hidden Farm → Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "hidden-farm", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-16", "order": 210},
  {"id": "p-22", "kind": "plan", "date": "2027-01-05", "start": "10:00", "end": "18:30", "title": "Free Time", "place": "Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 220},
  {"id": "p-23", "kind": "plan", "date": "2027-01-05", "start": "", "end": "", "title": "Perjalanan ke Sinar Warisan", "place": "Hotel Amaroossa → Sinar Warisan", "placeId": "sinar-warisan", "fromId": "h-amaroossa", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-17", "order": 230},
  {"id": "p-24", "kind": "plan", "date": "2027-01-05", "start": "18:30", "end": "21:00", "title": "Makan Malam di Sinar Warisan", "place": "Sinar Warisan", "placeId": "sinar-warisan", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Makan", "costId": "c-13", "order": 240},
  {"id": "p-25", "kind": "plan", "date": "2027-01-05", "start": "21:00", "end": "21:30", "title": "Perjalanan Pulang ke Hotel", "place": "Sinar Warisan → Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "sinar-warisan", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-18", "order": 250},
  {"id": "p-26", "kind": "plan", "date": "2027-01-05", "start": "21:30", "end": "00:00", "title": "Free Time dan Istirahat", "place": "Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 260},
  {"id": "p-27", "kind": "plan", "date": "2027-01-06", "start": "07:00", "end": "12:30", "title": "Free Time dan Check Out", "place": "Hotel Amaroossa", "placeId": "h-amaroossa", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 270},
  {"id": "p-28", "kind": "plan", "date": "2027-01-06", "start": "12:30", "end": "13:00", "title": "Perjalanan ke Sate Pak Hartono", "place": "Hotel Amaroossa → Sate Pak Hartono", "placeId": "sate-pak-hartono", "fromId": "h-amaroossa", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-23", "order": 280},
  {"id": "p-29", "kind": "plan", "date": "2027-01-06", "start": "13:00", "end": "14:00", "title": "Makan siang di Sate Pak Hartono", "place": "Sate Pak Hartono", "placeId": "sate-pak-hartono", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Makan", "costId": "c-20", "order": 290},
  {"id": "p-30", "kind": "plan", "date": "2027-01-06", "start": "14:00", "end": "14:30", "title": "Beli Camilan Es Duren", "place": "Es Duren", "placeId": "", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Makan", "costId": "c-21", "order": 300},
  {"id": "p-31", "kind": "plan", "date": "2027-01-06", "start": "", "end": "", "title": "Perjalanan ke Hotel", "place": "Sate Pak Hartono → Hotel Malaka", "placeId": "h-malaka", "fromId": "sate-pak-hartono", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-24", "order": 310},
  {"id": "p-32", "kind": "plan", "date": "2027-01-06", "start": "14:30", "end": "15:00", "title": "Check In Hotel", "place": "Hotel Malaka", "placeId": "h-malaka", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Akomodasi", "costId": "c-19", "order": 320},
  {"id": "p-33", "kind": "plan", "date": "2027-01-06", "start": "15:00", "end": "18:30", "title": "Free Time", "place": "Hotel Malaka", "placeId": "h-malaka", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 330},
  {"id": "p-34", "kind": "plan", "date": "2027-01-06", "start": "", "end": "", "title": "Perjalanan ke Abah Harja", "place": "Hotel Malaka → Abah Harja", "placeId": "abah-harja", "fromId": "h-malaka", "transport": "Jalan", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "", "order": 340},
  {"id": "p-35", "kind": "plan", "date": "2027-01-06", "start": "18:30", "end": "20:30", "title": "Makan Malam di Abah Harja", "place": "Abah Harja", "placeId": "abah-harja", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Makan", "costId": "c-22", "order": 350},
  {"id": "p-36", "kind": "plan", "date": "2027-01-06", "start": "20:30", "end": "00:00", "title": "Free Time dan Istirahat", "place": "Hotel Malaka", "placeId": "h-malaka", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 360},
  {"id": "p-37", "kind": "plan", "date": "2027-01-07", "start": "07:00", "end": "12:30", "title": "Free Time dan Check Out", "place": "Hotel Malaka", "placeId": "h-malaka", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 370},
  {"id": "p-38", "kind": "plan", "date": "2027-01-07", "start": "12:30", "end": "13:00", "title": "Perjalanan ke Sop Burtok", "place": "Hotel Malaka → Sop Burtok Burangrang", "placeId": "sop-burtok-burangrang", "fromId": "h-malaka", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-27", "order": 380},
  {"id": "p-39", "kind": "plan", "date": "2027-01-07", "start": "13:00", "end": "14:30", "title": "Makan siang di Sop Burtok", "place": "Sop Burtok Burangrang", "placeId": "sop-burtok-burangrang", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Makan", "costId": "c-26", "order": 390},
  {"id": "p-40", "kind": "plan", "date": "2027-01-07", "start": "14:30", "end": "15:00", "title": "Perjalanan ke Hotel Jae", "place": "Sop Burtok Burangrang → Hotel Jae", "placeId": "h-jae", "fromId": "sop-burtok-burangrang", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-28", "order": 400},
  {"id": "p-41", "kind": "plan", "date": "2027-01-07", "start": "", "end": "", "title": "Check In Hotel Jae", "place": "Hotel Jae", "placeId": "h-jae", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Akomodasi", "costId": "c-25", "order": 410},
  {"id": "p-42", "kind": "plan", "date": "2027-01-07", "start": "15:00", "end": "00:00", "title": "Free Time dan Istirahat", "place": "Hotel Jae", "placeId": "h-jae", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 420},
  {"id": "p-43", "kind": "plan", "date": "2027-01-08", "start": "07:00", "end": "12:30", "title": "Free Time dan Check Out", "place": "Hotel Jae", "placeId": "h-jae", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Istirahat", "costId": "", "order": 430},
  {"id": "p-44", "kind": "plan", "date": "2027-01-08", "start": "12:30", "end": "13:00", "title": "Perjalanan ke BBQ Mountain Boys", "place": "Hotel Jae → BBQ Mountain Boys", "placeId": "bmb-burger", "fromId": "h-jae", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-32", "order": 440},
  {"id": "p-45", "kind": "plan", "date": "2027-01-08", "start": "13:00", "end": "14:30", "title": "Makan siang di BBQ Mountain Boys", "place": "BBQ Mountain Boys", "placeId": "bmb-burger", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Makan", "costId": "c-29", "order": 450},
  {"id": "p-46", "kind": "plan", "date": "2027-01-08", "start": "", "end": "", "title": "Perjalanan beli Oleh-oleh", "place": "BBQ Mountain Boys → Toko Tahu Priangan & Bakso Goreng", "placeId": "tahu-priangan", "fromId": "bmb-burger", "transport": "Jalan", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "", "order": 460},
  {"id": "p-47", "kind": "plan", "date": "2027-01-08", "start": "14:30", "end": "16:00", "title": "Beli Oleh-oleh", "place": "Tahu Priangan", "placeId": "tahu-priangan", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Belanja", "costId": "c-30", "order": 470},
  {"id": "p-48", "kind": "plan", "date": "2027-01-08", "start": "16:00", "end": "18:00", "title": "Beli Oleh-oleh", "place": "Bakso Goreng", "placeId": "", "fromId": "", "transport": "", "note": "", "status": "Rencana", "type": "Belanja", "costId": "c-31", "order": 480},
  {"id": "p-49", "kind": "plan", "date": "2027-01-08", "start": "18:00", "end": "18:30", "title": "Ke Stasiun Bandung naik Whoosh", "place": "St. Bandung", "placeId": "ka-bandung", "fromId": "", "transport": "Taksi Online", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-33", "order": 490},
  {"id": "p-50", "kind": "plan", "date": "2027-01-08", "start": "18:30", "end": "19:30", "title": "Sampai Halim", "place": "Stasiun Halim", "placeId": "", "fromId": "", "transport": "Whoosh", "note": "", "status": "Rencana", "type": "Transportasi", "costId": "c-34", "order": 500},
  {"id": "c-01", "kind": "cost", "date": "2027-01-03", "title": "Stasiun Jatinegara", "category": "Transportasi", "amount": 40000, "actual": null, "method": "QRIS", "payer": "Dhita", "note": "", "order": 10},
  {"id": "c-02", "kind": "cost", "date": "2027-01-03", "title": "St. Jatinegara → St. Bandung", "category": "Transportasi", "amount": 265000, "actual": null, "method": "QRIS", "payer": "Dhita", "note": "", "order": 20},
  {"id": "c-03", "kind": "cost", "date": "2027-01-03", "title": "Mannaka", "category": "Makan & Minum", "amount": 433550, "actual": null, "method": "QRIS", "payer": "", "note": "", "order": 30, "tax": 0.15},
  {"id": "c-04", "kind": "cost", "date": "2027-01-03", "title": "Ali Borme", "category": "Makan & Minum", "amount": 82500, "actual": null, "method": "QRIS", "payer": "", "note": "", "order": 40, "tax": 0.1},
  {"id": "c-05", "kind": "cost", "date": "2027-01-03", "title": "Hotel Amaroossa", "category": "Akomodasi", "amount": 1550000, "actual": null, "method": "Kartu Kredit", "payer": "Yoga", "note": "", "order": 50},
  {"id": "c-06", "kind": "cost", "date": "2027-01-03", "title": "St. Bandung → Mannaka", "category": "Transport Lokal", "amount": 30000, "actual": null, "method": "", "payer": "", "note": "", "order": 60},
  {"id": "c-07", "kind": "cost", "date": "2027-01-03", "title": "Mannaka → Hotel Amaroossa", "category": "Transport Lokal", "amount": 30000, "actual": null, "method": "", "payer": "", "note": "", "order": 70},
  {"id": "c-08", "kind": "cost", "date": "2027-01-03", "title": "Hotel Amaroossa → Ali Borme", "category": "Transport Lokal", "amount": 35000, "actual": null, "method": "", "payer": "", "note": "", "order": 80},
  {"id": "c-09", "kind": "cost", "date": "2027-01-03", "title": "Ali Borme → Hotel Amaroossa", "category": "Transport Lokal", "amount": 35000, "actual": null, "method": "", "payer": "", "note": "", "order": 90},
  {"id": "c-10", "kind": "cost", "date": "2027-01-04", "title": "Tji Laki", "category": "Makan & Minum", "amount": 137500, "actual": null, "method": "", "payer": "", "note": "", "order": 100, "tax": 0.1},
  {"id": "c-11", "kind": "cost", "date": "2027-01-04", "title": "Makio", "category": "Makan & Minum", "amount": 585350, "actual": null, "method": "", "payer": "", "note": "", "order": 110, "tax": 0.15},
  {"id": "c-12", "kind": "cost", "date": "2027-01-05", "title": "Kedai Tujuh Pagi", "category": "Makan & Minum", "amount": 103950, "actual": null, "method": "", "payer": "", "note": "", "order": 120, "tax": 0.1},
  {"id": "c-13", "kind": "cost", "date": "2027-01-05", "title": "Sinar Warisan", "category": "Makan & Minum", "amount": 115000, "actual": null, "method": "", "payer": "", "note": "", "order": 130, "tax": 0.15},
  {"id": "c-14", "kind": "cost", "date": "2027-01-05", "title": "Hidden Farm", "category": "Makan & Minum", "amount": 205850, "actual": null, "method": "", "payer": "", "note": "", "order": 140, "tax": 0.15},
  {"id": "c-15", "kind": "cost", "date": "2027-01-05", "title": "Hotel Amaroossa → Hidden Farm", "category": "Transport Lokal", "amount": 55000, "actual": null, "method": "", "payer": "", "note": "", "order": 150},
  {"id": "c-16", "kind": "cost", "date": "2027-01-05", "title": "Hidden Farm → Hotel Amaroossa", "category": "Transport Lokal", "amount": 60000, "actual": null, "method": "", "payer": "", "note": "", "order": 160},
  {"id": "c-17", "kind": "cost", "date": "2027-01-05", "title": "Hotel Amaroossa → Sinar Warisan", "category": "Transport Lokal", "amount": 30000, "actual": null, "method": "", "payer": "", "note": "", "order": 170},
  {"id": "c-18", "kind": "cost", "date": "2027-01-05", "title": "Sinar Warisan → Hotel Amaroossa", "category": "Transport Lokal", "amount": 35000, "actual": null, "method": "", "payer": "", "note": "", "order": 180},
  {"id": "c-19", "kind": "cost", "date": "2027-01-06", "title": "Hotel Malaka", "category": "Akomodasi", "amount": 462220, "actual": null, "method": "Kartu Kredit", "payer": "Yoga", "note": "", "order": 190},
  {"id": "c-20", "kind": "cost", "date": "2027-01-06", "title": "Sate Pak Hartono", "category": "Makan & Minum", "amount": 193409, "actual": null, "method": "", "payer": "", "note": "", "order": 200, "tax": 0.15},
  {"id": "c-21", "kind": "cost", "date": "2027-01-06", "title": "Es Duren", "category": "Makan & Minum", "amount": 25000, "actual": null, "method": "", "payer": "", "note": "", "order": 210, "tax": 0},
  {"id": "c-22", "kind": "cost", "date": "2027-01-06", "title": "Abah Harja", "category": "Makan & Minum", "amount": 203550, "actual": null, "method": "", "payer": "", "note": "", "order": 220, "tax": 0.15},
  {"id": "c-23", "kind": "cost", "date": "2027-01-06", "title": "Hotel Amaroossa → Sate Pak Hartono", "category": "Transport Lokal", "amount": 35000, "actual": null, "method": "", "payer": "", "note": "", "order": 230},
  {"id": "c-24", "kind": "cost", "date": "2027-01-06", "title": "Sate Pak Hartono → Hotel Malaka", "category": "Transport Lokal", "amount": 30000, "actual": null, "method": "", "payer": "", "note": "", "order": 240},
  {"id": "c-25", "kind": "cost", "date": "2027-01-07", "title": "Hotel Jae", "category": "Akomodasi", "amount": 1163806, "actual": null, "method": "Kartu Kredit", "payer": "Yoga", "note": "", "order": 250},
  {"id": "c-26", "kind": "cost", "date": "2027-01-07", "title": "Sop Burtok Burangrang", "category": "Makan & Minum", "amount": 80500, "actual": null, "method": "", "payer": "", "note": "", "order": 260, "tax": 0.15},
  {"id": "c-27", "kind": "cost", "date": "2027-01-07", "title": "Hotel Malaka → Sop Burtok Burangrang", "category": "Transport Lokal", "amount": 35000, "actual": null, "method": "", "payer": "", "note": "", "order": 270},
  {"id": "c-28", "kind": "cost", "date": "2027-01-07", "title": "Sop Burtok Burangrang → Hotel Jae", "category": "Transport Lokal", "amount": 110000, "actual": null, "method": "", "payer": "", "note": "", "order": 280},
  {"id": "c-29", "kind": "cost", "date": "2027-01-08", "title": "BBQ Mountain Boys", "category": "Makan & Minum", "amount": 247250, "actual": null, "method": "", "payer": "", "note": "", "order": 290, "tax": 0.15},
  {"id": "c-30", "kind": "cost", "date": "2027-01-08", "title": "Tahu Priangan", "category": "Makan & Minum", "amount": 119600, "actual": null, "method": "", "payer": "", "note": "", "order": 300, "tax": 0.15},
  {"id": "c-31", "kind": "cost", "date": "2027-01-08", "title": "Bakso Goreng", "category": "Makan & Minum", "amount": 379500, "actual": null, "method": "", "payer": "", "note": "", "order": 310, "tax": 0.1},
  {"id": "c-32", "kind": "cost", "date": "2027-01-08", "title": "Hotel Jae → BBQ Mountain Boys", "category": "Transport Lokal", "amount": 85000, "actual": null, "method": "", "payer": "", "note": "", "order": 320},
  {"id": "c-33", "kind": "cost", "date": "2027-01-08", "title": "St. Bandung", "category": "Transport Lokal", "amount": 35000, "actual": null, "method": "", "payer": "", "note": "", "order": 330},
  {"id": "c-34", "kind": "cost", "date": "2027-01-08", "title": "Stasiun Halim", "category": "Transportasi", "amount": 700000, "actual": null, "method": "", "payer": "", "note": "", "order": 340},
  {"id": "q-h-amaroossa", "kind": "place", "place": {"id": "h-amaroossa", "name": "Amaroossa Hotel Bandung", "category": "Hotel", "address": "Jl. Aceh No.71A, Citarum, Kec. Bandung Wetan, Kota Bandung, Jawa Barat 40115", "hours": "Resepsionis 24 jam", "note": "Check-in mulai 14.00, check-out sampai 12.00.", "lat": -6.908499, "lng": 107.61848, "visited": false, "addedBy": "", "link": ""}},
  {"id": "q-h-malaka", "kind": "place", "place": {"id": "h-malaka", "name": "Malaka Hotel", "category": "Hotel", "address": "Jl. Halimun No.36, Malabar, Kec. Lengkong, Kota Bandung, Jawa Barat 40262", "hours": "Resepsionis 24 jam", "note": "Check-in mulai 14.00, check-out sampai 12.00.", "lat": -6.927032, "lng": 107.623138, "visited": false, "addedBy": "", "link": ""}},
  {"id": "q-h-jae", "kind": "place", "place": {"id": "h-jae", "name": "Jae", "category": "Hotel", "address": "Jl. Buniwangi No.168, Mekarwangi, Kec. Lembang, Kab. Bandung Barat, Jawa Barat 40391", "hours": "", "note": "Check-in mulai 15.00, check-out sampai 12.00.", "lat": -6.851824, "lng": 107.634362, "visited": false, "addedBy": "", "link": ""}},
  {"id": "q-hidden-farm", "kind": "place", "place": {"id": "hidden-farm", "name": "Hidden Farm Plantshop Cafe", "category": "Kuliner", "address": "Jl. Bukit Pakar Utara No.40, Ciburial, Kec. Cimenyan, Kab. Bandung, Jawa Barat 40198", "hours": "Senin–Minggu, 07.30–23.00 WIB", "note": "", "lat": -6.857842, "lng": 107.637098, "visited": false, "addedBy": "", "link": ""}},
  {"id": "q-sinar-warisan", "kind": "place", "place": {"id": "sinar-warisan", "name": "Sinar Warisan", "category": "Kuliner", "address": "Jl. Dipati Ukur No.1, Lebakgede, Kec. Coblong, Kota Bandung, Jawa Barat 40132", "hours": "Senin–Kamis & Sabtu 12.00–22.00 WIB, Jumat 13.00–22.00 WIB, Minggu 12.00–21.00 WIB", "note": "", "lat": -6.898163, "lng": 107.613324, "visited": false, "addedBy": "", "link": ""}},
  {"id": "q-sate-pak-hartono", "kind": "place", "place": {"id": "sate-pak-hartono", "name": "Sate Pak Hartono", "category": "Kuliner", "address": "Jl. Buah Batu No.45, Malabar, Kec. Lengkong, Kota Bandung, Jawa Barat 40262", "hours": "Senin–Minggu, 11.00–20.30 WIB", "note": "", "lat": -6.932567, "lng": 107.61872, "visited": false, "addedBy": "", "link": ""}},
  {"id": "q-sop-burtok-burangrang", "kind": "place", "place": {"id": "sop-burtok-burangrang", "name": "Sop Burtok Burangrang", "category": "Kuliner", "address": "Jl. Burangrang No.34, Burangrang, Kec. Lengkong, Kota Bandung, Jawa Barat 40262", "hours": "Senin–Minggu, 08.00–23.00 WIB", "note": "", "lat": -6.92667, "lng": 107.619243, "visited": false, "addedBy": "", "link": ""}},
  {"id": "q-kedai-tujuh-pagi", "kind": "place", "place": {"id": "kedai-tujuh-pagi", "name": "Kedai Tujuh Pagi", "category": "Kuliner", "address": "Jl. Aceh No.71, Citarum, Kec. Bandung Wetan, Kota Bandung, Jawa Barat 40115", "hours": "Senin–Minggu, 06.00–15.00 WIB", "note": "", "lat": -6.908752, "lng": 107.617818, "visited": false, "addedBy": "", "link": ""}}
];
