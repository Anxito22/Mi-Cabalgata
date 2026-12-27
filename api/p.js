// Vercel Serverless Function: POST /api/p  { action: create | view | add | owner, ... }
const crypto = require('crypto');
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const AL = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const OPEN = '2027-02-09'; // Martes de Carnaval: único día en que se abren los mensajes

async function R(...cmd) {
  const r = await fetch(URL_, { method: 'POST', headers: { Authorization: 'Bearer ' + TOK, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error('Base de datos: ' + j.error);
  return j.result;
}
const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
async function limited(ip, k, max, sec) { const key = 'rl:' + k + ':' + ip; const n = await R('INCR', key); if (n === 1) await R('EXPIRE', key, sec); return n > max; }
const isOpen = () => Date.now() >= new Date(OPEN + 'T00:00:00+01:00').getTime();
const YEAR = 60 * 60 * 24 * 400;

async function load(id) {
  const raw = id && /^[a-f0-9]{10}$/.test(id) ? await R('GET', 'p:' + id) : null;
  if (!raw) throw new Error('No encuentro esa cabalgata.');
  return JSON.parse(raw);
}
async function items(id, withMsg) {
  const l = await R('LRANGE', 'i:' + id, 0, -1);
  return (l || []).map(x => { const o = JSON.parse(x); return withMsg ? { t: o.t, c: o.c, f: o.f, m: o.m } : { t: o.t, c: o.c, f: o.f }; });
}

// Clasificación: se recalcula una vez por hora natural y se guarda en caché
async function top() {
  const h = Math.floor(Date.now() / 3600000), key = 'lb:' + h;
  const c = await R('GET', key);
  if (c) return JSON.parse(c);
  const z = (await R('ZREVRANGE', 'shares', 0, 149, 'WITHSCORES')) || [], ids = [], sc = [];
  for (let i = 0; i < z.length; i += 2) { ids.push(z[i]); sc.push(+z[i + 1]); }
  const ps = ids.length ? await R('MGET', ...ids.map(i => 'p:' + i)) : [];
  const list = [];
  ids.forEach((id, i) => { const p = ps[i] && JSON.parse(ps[i]); if (p && p.rank !== 0 && sc[i] > 0 && list.length < 50) list.push({ n: p.name, s: sc[i] }); });
  const out = { at: h * 3600000, list };
  await R('SET', key, JSON.stringify(out), 'EX', 7200);
  return out;
}
async function byCode(raw) {
  const code = clean(raw, 12).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const id = code ? await R('GET', 'c:' + code) : null;
  if (!id) throw new Error('Ese código no es válido.');
  return id;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  try {
    if (!URL_ || !TOK) throw new Error('Falta conectar la base de datos (mira el README).');
    const b = req.body || {};
    const ip = (req.headers['x-forwarded-for'] || 'x').split(',')[0].trim();

    if (b.action === 'create') {
      if (await limited(ip, 'c', 5, 3600)) throw new Error('Has creado demasiadas cabalgatas. Prueba más tarde.');
      const name = clean(b.name, 40);
      if (!name) throw new Error('Ponle un nombre a tu cabalgata.');
      const id = crypto.randomBytes(5).toString('hex');
      let code, ok = null;
      for (let k = 0; k < 5 && !ok; k++) {
        code = [...crypto.randomBytes(8)].map(x => AL[x % 32]).join('');
        ok = await R('SET', 'c:' + code, id, 'NX', 'EX', YEAR);
      }
      if (!ok) throw new Error('Inténtalo de nuevo.');
      await R('SET', 'p:' + id, JSON.stringify({ name, rank: b.rank === false ? 0 : 1 }), 'EX', YEAR);
      return res.json({ id, code });
    }

    if (b.action === 'view') {
      const p = await load(b.id);
      return res.json({ id: b.id, name: p.name, date: OPEN, open: isOpen(), items: await items(b.id, false) });
    }

    if (b.action === 'add') {
      if (await limited(ip, 'a', 12, 3600)) throw new Error('Demasiados disfraces seguidos. Espera un poco.');
      const p = await load(b.id);
      if (isOpen()) throw new Error('La cabalgata ya ha salido: no se admiten más disfraces.');
      const t = +b.t, c = +b.c, f = clean(b.f, 24), m = clean(b.m, 300);
      if (!(t >= 0 && t <= 7 && c >= 0 && c <= 4)) throw new Error('Disfraz no válido.');
      if (!f || !m) throw new Error('Escribe tu nombre y un mensaje.');
      if ((await R('LLEN', 'i:' + b.id)) >= 150) throw new Error('Esta cabalgata está llena.');
      await R('RPUSH', 'i:' + b.id, JSON.stringify({ t, c, f, m }));
      await R('EXPIRE', 'i:' + b.id, YEAR);
      return res.json({ ok: true });
    }

    if (b.action === 'owner') {
      if (await limited(ip, 'o', 20, 3600)) throw new Error('Demasiados intentos. Prueba más tarde.');
      const id = await byCode(b.code);
      const p = await load(id), open = isOpen(), sh = await R('ZSCORE', 'shares', id);
      return res.json({ id, name: p.name, date: OPEN, open, owner: true, rank: p.rank !== 0, shares: +sh || 0, items: await items(id, open) });
    }

    if (b.action === 'share') { // el dueño ha compartido su enlace (máx. 1 por minuto y parada)
      if (await limited(ip, 's', 40, 3600)) throw new Error('Demasiados envíos seguidos.');
      const id = await byCode(b.code);
      if (await R('SET', 'sh:' + id, '1', 'NX', 'EX', 60)) await R('ZINCRBY', 'shares', 1, id);
      return res.json({ shares: +(await R('ZSCORE', 'shares', id)) || 0 });
    }

    if (b.action === 'rank') { // apuntarse o salir de la clasificación pública
      const id = await byCode(b.code), p = await load(id);
      p.rank = b.on ? 1 : 0;
      await R('SET', 'p:' + id, JSON.stringify(p), 'EX', YEAR);
      return res.json({ rank: p.rank === 1 });
    }

    if (b.action === 'top') return res.json(await top());
    throw new Error('Acción desconocida.');
  } catch (e) {
    res.status(400).json({ error: e.message || 'Algo ha fallado.' });
  }
};
