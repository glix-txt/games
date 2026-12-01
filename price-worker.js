// Game Vault price server: a tiny Cloudflare Worker that asks the Steam UK store
// for prices and passes them back to your Game Vault site.
// Paste this whole file into a new Cloudflare Worker (free plan is plenty).
//
//   /price?appid=1091500     -> price for one Steam app
//   /search?term=Subnautica  -> finds the game on Steam UK by name, then prices it
//
// Replies look like: {"found":true,"appid":264710,"name":"Subnautica","free":false,"gbp":24.99}
// gbp is the normal full price (before any sale) in pounds.

const ALLOWED_ORIGINS = ['https://glix-txt.github.io']; // who may use this server
const CACHE_SECONDS = 60 * 60 * 12;                     // remember answers for 12 hours

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    const url = new URL(request.url);
    const reply = (obj, status = 200) =>
      new Response(JSON.stringify(obj), {
        status,
        headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${CACHE_SECONDS}` },
      });

    // Serve repeat questions from Cloudflare's cache so Steam is asked as little as possible.
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: 'GET' });
    const hit = await cache.match(cacheKey);
    if (hit) {
      const h = new Headers(hit.headers);
      for (const [k, v] of Object.entries(cors)) h.set(k, v);
      return new Response(hit.body, { status: hit.status, headers: h });
    }

    let result;
    try {
      if (url.pathname.endsWith('/price')) {
        const appid = (url.searchParams.get('appid') || '').replace(/\D/g, '');
        if (!appid) return reply({ error: 'appid needed' }, 400);
        result = await priceFor(appid);
      } else if (url.pathname.endsWith('/search')) {
        const term = (url.searchParams.get('term') || '').trim().slice(0, 120);
        if (!term) return reply({ error: 'term needed' }, 400);
        result = await searchAndPrice(term);
      } else {
        return reply({ ok: true, service: 'Game Vault price server', try: '/price?appid=264710' });
      }
    } catch (e) {
      return reply({ error: 'steam unavailable', detail: String(e.message || e) }, 502);
    }

    const res = reply(result);
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  },
};

async function steamJSON(u) {
  const r = await fetch(u, { headers: { 'Accept-Language': 'en-GB', 'User-Agent': 'GameVault/1.0 (personal library tracker)' } });
  if (!r.ok) throw new Error('Steam HTTP ' + r.status);
  return r.json();
}

async function priceFor(appid) {
  const j = await steamJSON(`https://store.steampowered.com/api/appdetails?appids=${appid}&cc=gb&l=english`);
  const entry = j && j[appid];
  if (!entry || !entry.success || !entry.data) return { found: false, appid: Number(appid) };
  const d = entry.data;
  if (d.is_free) return { found: true, appid: Number(appid), name: d.name, free: true, gbp: 0 };
  const p = d.price_overview;
  if (!p) return { found: true, appid: Number(appid), name: d.name, free: false, gbp: null }; // not for sale on its own
  if (p.currency && p.currency !== 'GBP') return { found: true, appid: Number(appid), name: d.name, free: false, gbp: null, currency: p.currency };
  return { found: true, appid: Number(appid), name: d.name, free: false, gbp: p.initial / 100, now: p.final / 100 };
}

const norm = (t) =>
  String(t || '').replace(/[™®©]/g, '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');

async function searchAndPrice(term) {
  const j = await steamJSON(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&cc=GB&l=english`);
  const items = (j && j.items) || [];
  const want = norm(term);
  const exact = items.find((x) => norm(x.name) === want);
  if (!exact) return { found: false, term, candidates: items.slice(0, 5).map((x) => x.name) };
  return priceFor(String(exact.id));
}
