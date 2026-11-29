// SwimDeck API – a small, polite proxy in front of Tempus Open.
//
//   GET /api/search?first=&last=&club=        find swimmers
//   GET /api/swimmer/:id?from=YYYY-MM-DD      personal bests (optionally since a date)
//   GET /api/swimmer/:id/event/:code          every swim in one event
//   GET /api/rank?event=&sex=&born=&from=&to=&time=   place in Sweden by birth year
//   GET /api/meet?id=|name=&date=, code=, sex=    result list for one event at a meet, with places
//   GET /api/para-class?name=&born=&club=           para classes from the national para records
//   GET /api/meets?name=&from=&to=                 competitions to import from
//   GET /api/meet/:id/swimmers?club=               swimmers at a meet (per club, or all on small meets)
//   POST /api/sync, GET|PUT|DELETE /api/sync/:token  sync a list between devices
//   GET /api/push/key, POST|DELETE /api/push          notifications for new personal bests
//   POST /api/feedback                                a message from the feedback form, becomes a private GitHub issue
//   GET /api/records                                  current world records and the latest masters list date
//   scheduled (cron): checks watched swimmers and sends push notifications; refreshes records once a day
//
// Every route accepts ?site=se (default) or ?site=fi.
// Responses are cached at the edge so Tempus sees as few requests as possible.

import { SITES, fetchOverview, fetchEvent, searchSwimmers, nationalCohort, rankIn, fetchMeet, searchMeets, meetSwimmers, paraRecords, paraClassFrom } from './tempus.js';
import { handleSync } from './sync.js';
import { handleFeedback } from './feedback.js';
import { handlePush, runCheck } from './push.js';
import { refreshRecords, getRecords } from './records.js';

const APP_URL = 'https://swimdeck.se/';

const TTL = {
  search: 60 * 60, // 1 h
  swimmer: 30 * 60, // 30 min
  event: 30 * 60,
  rank: 6 * 60 * 60, // 6 h
  meet: 6 * 60 * 60,
  meets: 60 * 60,
  meetSwimmers: 6 * 60 * 60,
  paraClass: 24 * 60 * 60,
};

/** Remember whether the upstream (Tempus) still answers in the shape we parse. */
export async function recordHealth(kv, r) {
  if (!r || !r.swimmers) return null; // nothing was checked this hour: keep the last result
  const prev = (await kv.get('health', 'json')) || {};
  const ok = r.failed < r.swimmers; // every lookup failing points to a changed page or a block
  const health = { ok, at: Date.now(), failed: r.failed, of: r.swimmers, since: ok ? undefined : prev.ok === false ? prev.since : Date.now() };
  if (!ok) console.log('ALERT upstream looks broken', JSON.stringify(health));
  await kv.put('health', JSON.stringify(health));
  return health;
}

export default {
  async scheduled(event, env, ctx) {
    if (!env.LISTS) return;
    ctx.waitUntil(refreshRecords(env.LISTS).then((r) => console.log('records', JSON.stringify(r))).catch((e) => console.log('records failed', e.message)));
    ctx.waitUntil(
      runCheck(env, async (id) => {
        const o = await fetchOverview(SITES.se, id);
        return { swimmer: o.swimmer, bests: o.bests };
      }, { appUrl: env.APP_URL || APP_URL }).then((r) => {
        console.log('push check', JSON.stringify(r));
        return recordHealth(env.LISTS, r);
      }).catch((e) => console.log('push check failed', e.message)),
    );
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!cors['Access-Control-Allow-Origin']) return json({ error: 'Origin not allowed' }, 403, {});

    // Routes that write to storage: a modest per-visitor limit (when the binding exists).
    const writes = request.method !== 'GET' && (url.pathname.startsWith('/api/push') || url.pathname.startsWith('/api/sync') || url.pathname === '/api/feedback');
    if (writes && env.WRITE_LIMIT) {
      const { success } = await env.WRITE_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
      if (!success) return json({ error: 'Too many requests, try again in a minute' }, 429, { ...cors, 'Retry-After': '60' });
    }

    if (url.pathname === '/api/push' || url.pathname.startsWith('/api/push/')) {
      try {
        const data = await handlePush(request, env, url.pathname);
        return json(data, 200, { ...cors, 'Cache-Control': 'no-store' });
      } catch (err) {
        return json({ error: err.message || 'Error' }, err.status || 500, cors);
      }
    }
    if (url.pathname === '/api/feedback') {
      try {
        const data = await handleFeedback(request, env);
        return json(data, 200, { ...cors, 'Cache-Control': 'no-store' });
      } catch (err) {
        return json({ error: err.message || 'Error' }, err.status || 500, { ...cors, ...(err.status === 405 ? { Allow: 'POST' } : {}) });
      }
    }
    if (url.pathname === '/api/health' && request.method === 'GET') {
      const h = env.LISTS ? await env.LISTS.get('health', 'json') : null;
      return json(h ? { ok: h.ok, checkedAt: h.at, since: h.since || null } : { ok: null }, 200, { ...cors, 'Cache-Control': 'no-store' });
    }
    if (url.pathname === '/api/records' && request.method === 'GET') {
      try {
        const data = await getRecords(env.LISTS);
        // first call after a deploy, or the cron has not run for a while: refresh in the background
        if (env.LISTS && (!data.checkedAt || Date.now() - data.checkedAt > 26 * 3600e3)) ctx.waitUntil(refreshRecords(env.LISTS).catch(() => {}));
        delete data.checkedAt;
        return json(data, 200, { ...cors, 'Cache-Control': 'public, max-age=3600' });
      } catch (err) {
        return json({ error: err.message || 'Error' }, 500, cors);
      }
    }
    if (url.pathname === '/api/sync' || url.pathname.startsWith('/api/sync/')) {
      try {
        const data = await handleSync(request, env, url.pathname);
        return json(data, 200, { ...cors, 'Cache-Control': 'no-store' });
      } catch (err) {
        return json({ error: err.message || 'Error' }, err.status || 500, cors);
      }
    }
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, cors);

    let bm;
    if ((bm = url.pathname.match(/^\/api\/swimmer\/(\d{1,9})\/bundle$/))) {
      const base = SITES[url.searchParams.get('site') || 'se'];
      if (!base) return json({ error: 'Unknown site' }, 400, cors);
      try {
        return json(await swimmerBundle(url, bm[1], base, ctx), 200, cors);
      } catch (err) {
        return json({ error: err.message || 'Error' }, err.status || 400, cors);
      }
    }

    const route = matchRoute(url.pathname);
    if (!route) return json({ error: 'Not found' }, 404, cors);

    const site = url.searchParams.get('site') || 'se';
    const base = SITES[site];
    if (!base) return json({ error: 'Unknown site' }, 400, cors);
    for (const k of ['from', 'to']) {
      const v = url.searchParams.get(k);
      if (v && !DAY.test(v)) return json({ error: `Bad ${k}` }, 400, cors);
    }

    // ?refresh=1 skips the edge cache (used by the app's "update" button).
    const fresh = url.searchParams.get('refresh') === '1';
    const cacheKey = new Request(cacheUrl(url), { method: 'GET' });
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit && (!fresh || isRecent(hit))) return withHeaders(hit, { ...cors, 'X-Cache': 'HIT' });

    try {
      const data = await route.run(base, url.searchParams);
      const res = json(data, 200, { 'Cache-Control': `public, max-age=${TTL[route.kind]}`, 'X-Fetched': String(Date.now()) });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      // A second copy that lives 30 days, only used when Tempus does not answer (below).
      ctx.waitUntil(cache.put(staleKey(cacheKey), json(data, 200, { 'Cache-Control': 'public, max-age=2592000', 'X-Fetched': String(Date.now()) })));
      return withHeaders(res, { ...cors, 'X-Cache': 'MISS' });
    } catch (err) {
      const old = err.status >= 500 || !err.status ? await cache.match(staleKey(cacheKey)) : null;
      if (old) return withHeaders(old, { ...cors, 'X-Cache': 'STALE' });
      const status = err.status || 502;
      return json({ error: err.message || 'Upstream error' }, status, cors);
    }
  },
};

const staleKey = (req) => new Request(req.url.replace(/^https:\/\/[^/]+/, 'https://stale.swimdeck.invalid'), { method: 'GET' });

function matchRoute(path) {
  let m;
  if (path === '/api/search') {
    return {
      kind: 'search',
      run: (base, q) => {
        const first = clean(q.get('first'));
        const last = clean(q.get('last'));
        const club = clean(q.get('club'));
        if (!first && !last && !club) throw Object.assign(new Error('Empty search'), { status: 400 });
        return searchSwimmers(base, { first, last, club, active: q.get('active') === '1', sex: q.get('sex') || '', page: q.get('page') || 1 });
      },
    };
  }
  if (path === '/api/rank') {
    return {
      kind: 'rank',
      run: async (base, q) => {
        const params = { code: Number(q.get('event')), sex: q.get('sex') === 'W' ? 'W' : 'M', born: Number(q.get('born')), from: q.get('from') || '', to: q.get('to') || '' };
        return rankIn(await cachedCohort(base, params), Number(q.get('time')));
      },
    };
  }
  if (path === '/api/para-class') {
    return {
      kind: 'paraClass',
      run: async (base, q) => paraClassFrom(await cachedParaRecords(base), { name: clean(q.get('name')), born: Number(q.get('born')) || null, club: clean(q.get('club')) }),
    };
  }
  if (path === '/api/meets') {
    return { kind: 'meets', run: (base, q) => searchMeets(base, { name: clean(q.get('name')), from: q.get('from') || '', to: q.get('to') || '', page: q.get('page') || 1 }) };
  }
  if ((m = path.match(/^\/api\/meet\/(\d{1,9})\/swimmers$/))) {
    const id = m[1];
    return { kind: 'meetSwimmers', run: (base, q) => meetSwimmers(base, id, { club: (q.get('club') || '').slice(0, 10) }) };
  }
  if (path === '/api/meet') {
    return {
      kind: 'meet',
      run: (base, q) => fetchMeet(base, { id: q.get('id'), name: clean(q.get('name')), date: q.get('date') || '', code: q.get('code'), sex: q.get('sex') || '' }),
    };
  }
  if ((m = path.match(/^\/api\/swimmer\/(\d{1,9})$/))) {
    const id = m[1];
    return { kind: 'swimmer', run: (base, q) => fetchOverview(base, id, { from: q.get('from'), to: q.get('to') }) };
  }
  if ((m = path.match(/^\/api\/swimmer\/(\d{1,9})\/event\/(\d{1,3})$/))) {
    const [, id, code] = m;
    return { kind: 'event', run: (base) => fetchEvent(base, id, code) };
  }
  return null;
}

const clean = (s) => (s || '').trim().slice(0, 60);

/** The national para records change rarely; read them once a week and share them between all lookups. */
async function cachedParaRecords(base) {
  const key = new Request(`https://cache.swimdeck.invalid/para-records?base=${encodeURIComponent(base)}`);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const hit = cache && (await cache.match(key));
  if (hit) return hit.json();
  const data = await paraRecords(base);
  if (cache) await cache.put(key, new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=2592000' } }));
  return data;
}

/** The national cohort (one birth year, event, period) is cached on its own, so every swimmer and time shares it. */
async function cachedCohort(base, params) {
  const key = new Request(`https://cache.swimdeck.invalid/cohort?${new URLSearchParams({ base, ...params })}`);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const hit = cache && (await cache.match(key));
  if (hit) return hit.json();
  const data = await nationalCohort(base, params);
  if (cache) await cache.put(key, new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${TTL.rank}` } }));
  return data;
}

/**
 * Several date ranges of one swimmer in a single request (the app needs 4–5 per swimmer).
 * Each range is cached under the same key as its own /api/swimmer/:id request, so the
 * load on Tempus is exactly what the separate requests gave. ?r=from_to, repeated; "_" = all time.
 * A range that fails gives {error} in its place instead of failing the whole bundle.
 */
export async function swimmerBundle(url, id, base, ctx, { cache = caches.default, fetchFn = fetchOverview } = {}) {
  const ranges = url.searchParams.getAll('r');
  if (!ranges.length || ranges.length > 6) throw Object.assign(new Error('Give 1–6 ranges'), { status: 400 });
  const fresh = url.searchParams.get('refresh') === '1';
  const site = url.searchParams.get('site') || 'se';
  const day = /^(\d{4}-\d{2}-\d{2})?$/;
  return Promise.all(
    ranges.map(async (r) => {
      const [from = '', to = ''] = r.split('_');
      if (!day.test(from) || !day.test(to)) return { error: 'Bad range' };
      const single = new URL(`/api/swimmer/${id}`, url);
      single.search = '';
      single.searchParams.set('site', site);
      if (from) single.searchParams.set('from', from);
      if (to) single.searchParams.set('to', to);
      const key = new Request(cacheUrl(single), { method: 'GET' });
      const hit = await cache.match(key);
      if (hit && (!fresh || isRecent(hit))) return hit.json();
      try {
        const data = await fetchFn(base, id, { from: from || null, to: to || null });
        const res = json(data, 200, { 'Cache-Control': `public, max-age=${TTL.swimmer}`, 'X-Fetched': String(Date.now()) });
        ctx.waitUntil(cache.put(key, res));
        return data;
      } catch (err) {
        return { error: err.message || 'Upstream error' };
      }
    }),
  );
}

// Only these query parameters make a different answer; anything else must not create new cache entries.
const KEY_PARAMS = new Set(['site', 'from', 'to', 'r', 'born', 'sex', 'event', 'club', 'name', 'page', 'date', 'first', 'last', 'code', 'active', 'time', 'id']);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// "Update" may go past the cache, but not more than once per this long for the same request.
export const REFRESH_COOLDOWN_MS = 2 * 60 * 1000;

export function cacheUrl(url) {
  const u = new URL(url);
  for (const k of [...new Set(u.searchParams.keys())]) if (!KEY_PARAMS.has(k)) u.searchParams.delete(k);
  u.searchParams.sort();
  return u.toString();
}

/** True when a cached response was fetched from Tempus less than the cooldown ago. */
export function isRecent(res, now = Date.now()) {
  const at = Number(res?.headers?.get('X-Fetched'));
  return Number.isFinite(at) && at > 0 && now - at < REFRESH_COOLDOWN_MS;
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = (env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim());
  const ok = allowed.includes('*') || !origin || allowed.includes(origin);
  if (!ok) return {};
  return {
    'Access-Control-Allow-Origin': allowed.includes('*') || !origin ? '*' : origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function withHeaders(res, headers) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  return out;
}
