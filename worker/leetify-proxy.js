// Cloudflare Worker: Leetify proxy (profile + recent-match stats)
//
// Leetify's public API (api-public.cs-prod.leetify.com) sends NO CORS headers,
// so the widget — a static GitHub Pages site — can't read its responses from a
// browser: the fetch is blocked before any HTTP status is seen and surfaces as
// "Failed to fetch" (in OBS's Chromium browser source too). It's the single most
// common overlay failure. This Worker sits in front of the two endpoints the
// Premier path needs, adds CORS so the browser can read them, and keeps the
// (optional) Leetify API key server-side — out of the public bundle:
//   • GET ?steam64_id=<17-digit id>            → v3/profile         (identity, ranks, recent_matches)
//   • GET ?steam64_id=<17-digit id>&matches=1  → v3/profile/matches (per-match kills/deaths)
//
// Keyed by Steam64 ID, the same identity the whole widget uses. It's a thin
// pass-through: the upstream JSON is forwarded verbatim with our own CORS and a
// short success cache, so the client (src/shared/api.ts) does all the parsing.
//
// Setup (see worker/README.md for details):
//   1. (Optional) get a Leetify API key from https://leetify.com to raise rate limits.
//   2. Deploy this Worker:
//        wrangler deploy --config wrangler.leetify.toml
//      (or create a Worker in the dashboard and paste in this file).
//   3. (Optional) add the key as a secret:
//        wrangler secret put LEETIFY_KEY --config wrangler.leetify.toml
//   4. Point the widget at this Worker's URL via VITE_LEETIFY_PROXY_URL
//      (see the repo README).

// Only these site origins may call the Worker from a browser. CORS is what stops
// other websites from spending your Leetify rate limit. Add or remove entries
// here (scheme + host only, no trailing slash or path).
const ALLOWED_ORIGINS = new Set([
  'https://levanisart.github.io',
  'https://sidkapahi.github.io',
  'https://cs2widget.kapkit.ca',
  'https://kapkit-cs2overlay.sid-kapahi.workers.dev', // Cloudflare production URL
  'http://localhost:5173', // local dev (npm run dev)
]);

// Cloudflare preview deployments of the site: every branch and every upload
// gets its own <prefix>-kapkit-cs2overlay.sid-kapahi.workers.dev host. Only
// Workers on this account can live under that subdomain.
const PREVIEW_ORIGIN = /^https:\/\/[a-z0-9-]+-kapkit-cs2overlay\.sid-kapahi\.workers\.dev$/;

function isAllowedOrigin(origin) {
  return ALLOWED_ORIGINS.has(origin) || PREVIEW_ORIGIN.test(origin);
}

const LEETIFY_BASE = 'https://api-public.cs-prod.leetify.com/v3/profile';

// Per-try deadline and number of tries for the upstream call (see fetch below).
const UPSTREAM_TIMEOUT_MS = 3000;
const UPSTREAM_ATTEMPTS = 2;

// Builds the CORS headers for a request. When the caller's Origin is on the
// allowlist we echo it back (the CORS spec allows only one origin per response,
// so it can't be a static list); otherwise no Allow-Origin is sent and the
// browser blocks the response. `Vary: Origin` keeps caches from mixing origins.
function corsHeaders(request) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    Vary: 'Origin',
  };
  const origin = request.headers.get('Origin');
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

// Fallback copies of the last good answer per player and endpoint, served when
// Leetify hangs or errors on every try, so the card shows slightly older stats
// instead of an error. Two layers:
//   • memory: this Worker instance's own copy. No setup, but an instance can be
//     restarted at any time, which empties it.
//   • KV (optional): bind a KV namespace as LEETIFY_CACHE and copies survive
//     restarts for a day. Writes are spaced out (one per player and endpoint
//     every KV_WRITE_EVERY_MS per instance) to stay inside KV's free write quota.
// The Cache API would be the obvious tool, but it does nothing on workers.dev.
const memoryCopies = new Map(); // key -> { body, savedAt, kvWrittenAt }
const MEMORY_MAX_ENTRIES = 500;
const KV_TTL_SECONDS = 24 * 60 * 60;
const KV_WRITE_EVERY_MS = 30 * 60 * 1000;
// How long a memory copy counts as current and is served without asking Leetify.
// Under the 60s overlay poll, so a lone overlay still gets fresh stats each poll.
const FRESH_MS = 25 * 1000;

// Until when overlay requests skip Leetify after it answered 429.
// shortcut: per Worker instance, so other instances learn of the limit on their
// own 429; a shared pause would need KV or a Durable Object.
let overlayPauseUntil = 0;
const DEFAULT_PAUSE_MS = 30 * 1000;
const MAX_PAUSE_MS = 2 * 60 * 1000;

function retryAfterMs(res) {
  const secs = Number(res.headers.get('Retry-After'));
  return secs > 0 ? Math.min(secs * 1000, MAX_PAUSE_MS) : DEFAULT_PAUSE_MS;
}

function saveCopy(env, ctx, key, body) {
  const now = Date.now();
  const prev = memoryCopies.get(key);
  const kvDue = env.LEETIFY_CACHE && (!prev || now - (prev.kvWrittenAt || 0) > KV_WRITE_EVERY_MS);
  memoryCopies.delete(key); // re-insert so the Map's order is least recently saved first
  memoryCopies.set(key, { body, savedAt: now, kvWrittenAt: kvDue ? now : prev?.kvWrittenAt || 0 });
  if (memoryCopies.size > MEMORY_MAX_ENTRIES) {
    memoryCopies.delete(memoryCopies.keys().next().value);
  }
  if (kvDue) {
    ctx.waitUntil(
      env.LEETIFY_CACHE.put(key, body, { expirationTtl: KV_TTL_SECONDS }).catch(() => {}),
    );
  }
}

async function loadCopy(env, key) {
  const mem = memoryCopies.get(key);
  if (mem) return mem.body;
  if (!env.LEETIFY_CACHE) return null;
  try {
    return await env.LEETIFY_CACHE.get(key);
  } catch {
    return null;
  }
}

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: cors });
    }

    const url = new URL(request.url);
    const steam64 = (url.searchParams.get('steam64_id') || '').trim();
    // Steam64 IDs are 17-digit numbers; reject anything else so the Worker can't
    // be used as an open proxy for arbitrary Leetify API calls.
    if (!/^\d{17}$/.test(steam64)) {
      return json({ error: 'Invalid or missing steam64_id' }, 400, cors);
    }

    // `matches=1` selects the match-list endpoint (per-match kills/deaths); its
    // absence means the profile payload. Any value counts — the client only ever
    // sends `matches=1`.
    const wantMatches = url.searchParams.get('matches') !== null;
    const target = `${LEETIFY_BASE}${wantMatches ? '/matches' : ''}?steam64_id=${steam64}`;

    const copyKey = `${wantMatches ? 'matches' : 'profile'}:${steam64}`;

    // A copy fetched in the last FRESH_MS is served as is. Leetify rate-limits
    // our one API key across every overlay (429s were the overlay's main error
    // in Dec 2026), and an overlay plus the customizer, or two sources for the
    // same player, would otherwise each spend a call on the same answer.
    const fresh = memoryCopies.get(copyKey);
    if (fresh && Date.now() - fresh.savedAt < FRESH_MS) {
      return new Response(fresh.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=30',
          ...cors,
        },
      });
    }

    // The API key is sent server-side and never reaches the browser. Leetify
    // now refuses requests without one (401), so the LEETIFY_KEY secret is
    // required.
    const headers = {};
    if (env.LEETIFY_KEY) headers._leetify_key = env.LEETIFY_KEY;

    // Leetify's API sometimes hangs for ~30s and then 504s, while a fresh
    // request answers in about a second. Give each try a short deadline and
    // try twice, so a hang costs a few seconds instead of half a minute (and
    // stays under the widget's own 7s per-attempt deadline).
    // While Leetify is rate-limiting us, overlays don't call it: they get their
    // last good copy (or the 429), so the calls Leetify still allows go to
    // people setting up an overlay on the site, who have no copy to fall back on.
    const fromOverlay = url.searchParams.get('from') === 'overlay';
    let upstream;
    if (fromOverlay && Date.now() < overlayPauseUntil) {
      upstream = new Response('Too many requests', { status: 429 });
    }
    for (let attempt = 0; !upstream && attempt < UPSTREAM_ATTEMPTS; attempt++) {
      try {
        upstream = await fetch(target, {
          headers,
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        if (upstream.status === 429) overlayPauseUntil = Date.now() + retryAfterMs(upstream);
        if (upstream.status < 500) break;
      } catch {
        upstream = undefined;
      }
    }
    if (!upstream || upstream.status >= 500 || upstream.status === 429) {
      // Leetify is down, hanging or rate-limiting us: answer with the last good
      // copy if we have one.
      const copy = await loadCopy(env, copyKey);
      if (copy) {
        return new Response(copy, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Leetify-Fallback': '1',
            ...cors,
          },
        });
      }
    }
    if (!upstream) {
      return json({ error: 'Failed to reach the Leetify API' }, 502, cors);
    }

    // Thin pass-through: forward the upstream body and status with our own CORS.
    // Read it as text so a non-JSON upstream error still forwards cleanly, and
    // cache successes briefly (the widget polls on its own refresh interval)
    // while never caching errors — a cached 4xx/5xx would stick in the browser
    // and keep masking an already-recovered API.
    const body = await upstream.text();
    if (upstream.ok) saveCopy(env, ctx, copyKey, body);
    return new Response(body, {
      status: upstream.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': upstream.ok ? 'public, max-age=30' : 'no-store',
        ...cors,
      },
    });
  },
};

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...cors,
    },
  });
}
