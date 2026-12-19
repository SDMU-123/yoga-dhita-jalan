// API "Jalan-jalan Bandung" untuk Vercel (Node.js Serverless Function) — satu file saja.
//
//   GET    /api/places                 → semua lokasi
//   POST   /api/places  {place}        → tambah / ubah lokasi
//   POST   /api/places  {seed:[...]}   → isi data awal (hanya sekali)
//   DELETE /api/places?id=...          → hapus lokasi
//   GET    /api/places?resolve=<link>  → baca titik & nama dari link Google Maps (termasuk maps.app.goo.gl)
//
// Variabel lingkungan di Vercel:
//   Database Upstash Redis (otomatis terisi saat database disambungkan di tab Storage):
//     ..._KV_REST_API_URL + ..._KV_REST_API_TOKEN   atau   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
//   APP_PASSCODE  → kode sandi bersama (disarankan)

const HASH_KEY = 'jjb:places';
const SEEDED_KEY = 'jjb:seeded';

/** Cari variabel database apa pun awalan (prefix) yang dipilih saat menyambungkan di Vercel. */
function findEnv(suffixes) {
  for (const suffix of suffixes) {
    if (process.env[suffix]) return process.env[suffix];
    const key = Object.keys(process.env).find((k) => k.endsWith('_' + suffix) && process.env[k]);
    if (key) return process.env[key];
  }
  return '';
}
const REDIS_URL = findEnv(['KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL']);
const REDIS_TOKEN = findEnv(['KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN']);

async function redis(command) {
  const r = await fetch(REDIS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) throw new Error(data.error || `Redis HTTP ${r.status}`);
  return data.result;
}

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

function cleanPlace(input) {
  const lat = Number(input.lat);
  const lng = Number(input.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new Error('Koordinat tidak valid');
  }
  const name = str(input.name, 120);
  if (!name) throw new Error('Nama tempat wajib diisi');
  const link = str(input.link, 600);
  const id = str(input.id, 80).replace(/[^a-zA-Z0-9_-]/g, '') || `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const now = Date.now();
  return {
    id,
    name,
    category: str(input.category, 40) || 'Lainnya',
    address: str(input.address, 300),
    hours: str(input.hours, 200),
    note: str(input.note, 500),
    link: /^https?:\/\//i.test(link) ? link : '',
    lat: Math.round(lat * 1e6) / 1e6,
    lng: Math.round(lng * 1e6) / 1e6,
    visited: Boolean(input.visited),
    addedBy: str(input.addedBy, 40),
    createdAt: Number(input.createdAt) || now,
    updatedAt: now
  };
}

// ───────────── Membaca link Google Maps ─────────────
const GOOGLE_HOST = /(^|\.)(google\.[a-z.]+|goo\.gl|app\.goo\.gl|maps\.app\.goo\.gl|googleusercontent\.com)$/i;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function coordsFromText(t) {
  const s = decodeURIComponent(String(t || '').replace(/\+/g, ' '));
  const pats = [
    /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/,
    /@(-?\d+\.\d+),(-?\d+\.\d+)/,
    /[?&](?:q|query|ll|center|destination|daddr)=(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/,
    /center=(-?\d+\.\d+)(?:%2C|,)(-?\d+\.\d+)/i
  ];
  for (const re of pats) {
    const m = s.match(re);
    if (m) {
      const lat = parseFloat(m[1]), lng = parseFloat(m[2]);
      if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng };
    }
  }
  return null;
}

/** Nama dari link: /maps/place/<Nama>/ (pasti nama), atau ?q=<Nama, Alamat> (nama = bagian pertama). */
function nameFromUrl(u) {
  const m = u.match(/\/maps\/place\/([^/@?]+)/);
  if (m) return { name: decodeURIComponent(m[1].replace(/\+/g, ' ')), sure: true, rest: '' };
  const q = u.match(/[?&]q=([^&]+)/);
  if (q) {
    const txt = decodeURIComponent(q[1].replace(/\+/g, ' '));
    if (!/^-?\d+\.\d+\s*,\s*-?\d+\.\d+$/.test(txt)) {
      const parts = txt.split(',');
      return { name: parts[0].trim(), sure: false, rest: parts.slice(1).join(',').trim() };
    }
  }
  return { name: '', sure: false, rest: '' };
}

const decodeHtml = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

async function resolveGoogleMaps(raw) {
  let url = String(raw || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('Link tidak valid');

  // Ikuti pengalihan (maks. 6 kali), hanya ke domain Google.
  for (let i = 0; i < 6; i++) {
    const host = new URL(url).hostname;
    if (!GOOGLE_HOST.test(host)) throw new Error('Hanya link Google Maps yang didukung');
    if (coordsFromText(url)) break;
    const r = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA, 'Accept-Language': 'id,en;q=0.8' } });
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc) { url = new URL(loc, url).toString(); continue; }
    break;
  }

  let coords = coordsFromText(url);
  const fromUrl = nameFromUrl(url);
  let name = fromUrl.sure ? fromUrl.name : '';
  let address = fromUrl.rest;

  // Bila link akhir belum memuat koordinat/nama, baca halaman Google Maps (og:image berisi titik pusat).
  if (!coords || !name) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'id,en;q=0.8' } });
      const html = (await r.text()).slice(0, 600000);
      if (!coords) {
        const og = html.match(/<meta[^>]+content="([^"]*staticmap[^"]*)"/i);
        coords = (og && coordsFromText(decodeHtml(og[1]))) || coordsFromText(html.match(/@-?\d+\.\d+,-?\d+\.\d+/)?.[0] || '');
      }
      const title = html.match(/<meta[^>]+(?:property|itemprop)="(?:og:title|name)"[^>]+content="([^"]+)"/i) ||
                    html.match(/<meta[^>]+content="([^"]+)"[^>]+(?:property|itemprop)="(?:og:title|name)"/i);
      const desc = html.match(/<meta[^>]+(?:property|itemprop)="(?:og:description|description)"[^>]+content="([^"]+)"/i) ||
                   html.match(/<meta[^>]+content="([^"]+)"[^>]+(?:property|itemprop)="(?:og:description|description)"/i);
      if (title && !name) {
        const t = decodeHtml(title[1]).split(' · ')[0].replace(/\s*-\s*Google Maps$/i, '').trim();
        if (t && !/^google maps$/i.test(t)) name = t;
      }
      if (desc) address = decodeHtml(desc[1]).split(' · ')[0].trim() || address;
    } catch (_) { /* cukup dengan yang sudah ada */ }
  }
  if (!name) name = fromUrl.name;

  return { lat: coords ? coords.lat : null, lng: coords ? coords.lng : null, name, address, finalUrl: url };
}

// ───────────── Handler ─────────────
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const passcode = process.env.APP_PASSCODE;
  if (passcode && req.headers['x-passcode'] !== passcode) {
    return res.status(401).json({ error: 'wrong_passcode' });
  }

  try {
    // Membaca link Google Maps tidak butuh database.
    if (req.method === 'GET' && req.query && req.query.resolve) {
      const out = await resolveGoogleMaps(req.query.resolve);
      return res.status(200).json(out);
    }

    if (!REDIS_URL || !REDIS_TOKEN) {
      return res.status(503).json({ error: 'storage_not_configured' });
    }

    if (req.method === 'GET') {
      const [flat, seeded] = await Promise.all([redis(['HGETALL', HASH_KEY]), redis(['GET', SEEDED_KEY])]);
      const places = [];
      for (let i = 1; i < (flat || []).length; i += 2) {
        try { places.push(JSON.parse(flat[i])); } catch (_) { /* lewati data rusak */ }
      }
      places.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      return res.status(200).json({ places, seeded: Boolean(seeded) });
    }

    if (req.method === 'POST' || req.method === 'PUT') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};

      if (Array.isArray(body.seed)) {
        // SET NX: hanya berhasil sekali, jadi data awal tidak pernah dobel.
        const first = await redis(['SET', SEEDED_KEY, '1', 'NX']);
        if (first === 'OK' && body.seed.length) {
          const args = ['HSET', HASH_KEY];
          body.seed.slice(0, 500).forEach((p) => {
            try { const c = cleanPlace(p); c.createdAt = Number(p.createdAt) || c.createdAt; args.push(c.id, JSON.stringify(c)); } catch (_) {}
          });
          if (args.length > 2) await redis(args);
        }
        return res.status(200).json({ seeded: true, applied: first === 'OK' });
      }

      const place = cleanPlace(body.place || body);
      await redis(['HSET', HASH_KEY, place.id, JSON.stringify(place)]);
      return res.status(200).json({ place });
    }

    if (req.method === 'DELETE') {
      const id = str(req.query.id, 80);
      if (!id) return res.status(400).json({ error: 'id wajib diisi' });
      await redis(['HDEL', HASH_KEY, id]);
      return res.status(200).json({ ok: true });
    }

    res.setHeader('Allow', 'GET, POST, PUT, DELETE');
    return res.status(405).json({ error: 'method_not_allowed' });
  } catch (err) {
    const msg = err && err.message ? err.message : 'Terjadi kesalahan';
    const status = /wajib|tidak valid|didukung/.test(msg) ? 400 : 500;
    return res.status(status).json({ error: msg });
  }
};
