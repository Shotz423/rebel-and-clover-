/* ================================================================
   REBEL & CLOVER — FITTING ROOM  (Cloudflare Pages Function)
   ----------------------------------------------------------------
   Shoppers upload a photo, pick up to 3 pieces, and an AI try-on
   model (Bria Virtual Try-On on fal.ai, about $0.04 per picture)
   returns a picture of them wearing it.

   Switches on when the fal.ai key is saved in Cloudflare:
   Workers & Pages → rebel-and-clover → Settings → Variables and
   Secrets → Add → Type: Secret → Name: FAL_KEY → Value: (your key)

   Cost control:
   • Use prepaid fal.ai credit with auto top-up OFF — when it runs
     out, try-on just pauses. Nothing else on the site is affected.
   • Each visitor gets TRYON_DAILY_LIMIT tries per day (also set as
     a Cloudflare variable with the same name to change it).
   • Photos are not stored by this site. They go to fal.ai only to
     make the picture, and the result comes straight back inline.
   ================================================================ */

const MODEL = 'bria/fibo-edit-1.5/virtual-try-on';
const DEFAULT_DAILY_LIMIT = 6;
const MAX_PERSON = 4_500_000;   // characters of the data: URL (~3.3 MB photo)
const MAX_GARMENT = 2_500_000;
const TRY_EXTRA = new Set(['bandana', 'bag']);

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

let catalogCache = null;
async function loadCatalog(context) {
  if (catalogCache) return catalogCache;
  const res = await context.env.ASSETS.fetch(new URL('/', context.request.url));
  const m = (await res.text()).match(/<script id="rc-data" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('catalog not found');
  const data = JSON.parse(m[1]);
  catalogCache = Object.fromEntries((data.products || []).map(p => [p.id, p]));
  return catalogCache;
}
const tryable = p => p && p.type !== 'capsule' && !p.comingSoon &&
  (p.dept === 'apparel' || p.dept === 'hats' || (p.dept === 'accessories' && TRY_EXTRA.has(p.type)));

const NOUN = { tee: 't-shirt', hoodie: 'hoodie', crewneck: 'crewneck sweatshirt', polo: 'polo shirt', top: 'jacket', shorts: 'shorts',
  cap: 'cap', beanie: 'beanie', bandana: 'bandana', bag: 'bag' };
function placement(p) {
  const n = NOUN[p.type] || 'garment';
  if (p.dept === 'hats') return `Put the ${n} on the person's head, worn naturally.`;
  if (p.type === 'shorts') return `Dress the person in the ${n}, replacing what they wear on their lower body.`;
  if (p.type === 'bandana') return `Tie the ${n} loosely around the person's neck.`;
  if (p.type === 'bag') return `Have the person carry the ${n} naturally in one hand.`;
  return `Dress the person in the ${n}, replacing what they wear on their upper body.`;
}

function setting(env, name, dflt) {
  const v = env && env[name];
  return v === undefined || v === null || v === '' ? dflt : Number(v) || dflt;
}

/* per-visitor daily limit, kept in Cloudflare's edge cache (no database needed) */
async function bump(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const day = new Date().toISOString().slice(0, 10);
  const key = new Request(`https://tryon-limit.internal/${encodeURIComponent(ip)}/${day}`);
  const cache = caches.default;
  const hit = await cache.match(key);
  const n = hit ? Number(await hit.text()) || 0 : 0;
  if (n >= setting(env, 'TRYON_DAILY_LIMIT', DEFAULT_DAILY_LIMIT)) return false;
  await cache.put(key, new Response(String(n + 1), { headers: { 'cache-control': 'max-age=86400' } }));
  return true;
}

const okData = (s, max) => typeof s === 'string' && s.length < max && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s);
const sameOrigin = request => {
  const o = request.headers.get('origin');
  return !!o && o === new URL(request.url).origin;
};

/* GET /api/tryon                → { ready }
   GET /api/tryon?s=…&r=…        → poll a running try-on */
export async function onRequestGet({ request, env }) {
  const key = env && env.FAL_KEY;
  const q = new URL(request.url).searchParams;
  if (!q.get('s')) return json({ ready: !!key });
  if (!key) return json({ error: 'The fitting room is closed right now.' }, 503);
  const s = q.get('s'), r = q.get('r');
  const allowed = u => typeof u === 'string' && u.startsWith('https://queue.fal.run/bria/');
  if (!allowed(s) || !allowed(r)) return json({ error: 'Bad request.' }, 400);
  try {
    const st = await fetch(s, { headers: { Authorization: `Key ${key}` } });
    const sj = await st.json().catch(() => ({}));
    if (!st.ok) return json({ error: 'We lost track of that try-on. Please try again.' }, 502);
    if (sj.status !== 'COMPLETED') return json({ pending: true, queue: sj.queue_position || 0 });
    const rs = await fetch(r, { headers: { Authorization: `Key ${key}` } });
    const out = await rs.json().catch(() => ({}));
    const img = (out.image && out.image.url) || (out.images && out.images[0] && out.images[0].url);
    if (!rs.ok || !img) {
      console.log('try-on failed', rs.status, JSON.stringify(out).slice(0, 300));
      return json({ error: 'That photo did not work. Try a clearer photo facing the camera, with your whole top half in view.' }, 502);
    }
    return json({ image: img });
  } catch (e) {
    return json({ error: 'Could not reach the fitting room. Please try again.' }, 502);
  }
}

/* POST /api/tryon  { person: dataURL, garments: [{ id, image: dataURL }] }  → { status, result } */
export async function onRequestPost(context) {
  const { request, env } = context;
  const key = env && env.FAL_KEY;
  if (!key) return json({ error: 'The fitting room is closed right now.' }, 503);
  if (!sameOrigin(request)) return json({ error: 'Not allowed.' }, 403);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Bad request.' }, 400); }
  const garments = Array.isArray(body && body.garments) ? body.garments.slice(0, 3) : [];
  if (!okData(body && body.person, MAX_PERSON)) return json({ error: 'Please add a JPG or PNG photo of yourself.' }, 400);
  if (!garments.length) return json({ error: 'Pick at least one piece to try on.' }, 400);
  let catalog;
  try { catalog = await loadCatalog(context); } catch { return json({ error: 'Store catalog unavailable. Please try again.' }, 500); }
  const picked = [];
  for (const g of garments) {
    const p = catalog[g && g.id];
    if (!tryable(p) || !okData(g.image, MAX_GARMENT)) return json({ error: 'One of the pieces can’t be tried on. Please remove it and try again.' }, 400);
    picked.push({ p, image: g.image });
  }
  if (!(await bump(request, env))) return json({ error: 'You’ve used today’s try-ons. Come back tomorrow!' }, 429);

  const instruction = picked.map(x => placement(x.p)).join(' ') +
    ' Keep the person’s face, hair, skin tone, body shape, pose and background exactly the same.' +
    ' Keep every color, logo and print on the clothing exactly as shown in the product images.';
  const input = { person_image_url: body.person, garment_image_urls: picked.map(x => x.image), instruction, sync_mode: true };

  let res, out;
  try {
    res = await fetch(`https://queue.fal.run/${MODEL}`, {
      method: 'POST',
      headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    out = await res.json().catch(() => ({}));
  } catch (e) {
    return json({ error: 'Could not reach the fitting room. Please try again.' }, 502);
  }
  if (!res.ok || !out.status_url || !out.response_url) {
    console.log('fal submit error', res && res.status, JSON.stringify(out).slice(0, 300));
    if (res && (res.status === 401 || res.status === 402 || res.status === 403))
      return json({ error: 'The fitting room is taking a short break. Please check back later.' }, 503);
    return json({ error: 'The fitting room is busy. Please try again in a minute.' }, 502);
  }
  return json({ status: out.status_url, result: out.response_url });
}
