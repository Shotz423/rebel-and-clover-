/* ================================================================
   REBEL & CLOVER — MEMBER HQ  (Cloudflare Pages Function)

   GET    /api/member?config=1  → public settings the site needs to show sign-in
   GET    /api/member           → the signed-in member's HQ: orders, downloads,
                                  points, rank, early-access drops
   DELETE /api/member           → deletes the signed-in member's account

   Accounts live in Brian's Supabase project. Orders and points come straight
   from Stripe (matched to the member's verified email), so nobody — not even
   staff — can edit a points balance by hand.

   Cloudflare → Workers & Pages → rebel-and-clover → Settings → Variables and Secrets:
     SUPABASE_URL               (Plain text)  https://xxxx.supabase.co
     SUPABASE_ANON_KEY          (Plain text)  the "anon / publishable" key (safe to be public)
     SUPABASE_SERVICE_ROLE_KEY  (Secret)      only used to delete an account on request
     MEMBER_PROVIDERS           (Plain text, optional)  e.g. "email,google,apple"
                                 — list only the sign-in methods switched on in Supabase
   Uses the same STRIPE_SECRET_KEY as checkout.
   ================================================================ */

/* ---------- RANK RULES — DRAFT, waiting for Brian's approval ----------
   LIVE:false → members see their points, but ranks/perks show as "coming soon".
   When Brian approves (or changes the numbers), edit below and set LIVE:true. */
const RULES = {
  LIVE: false,
  POINTS_PER_DOLLAR: 1, // on the order subtotal (shipping and tax don't earn points)
  // Early access to drops is earned, not given at sign-up: members need this many points
  // (100 = Trailblazer). Set to 0 to give every member early access.
  EARLY_ACCESS_MIN_POINTS: 100,
  RANKS: [
    { name: 'Rookie', min: 0, perk: 'Points on every order and an email when a drop opens.' },
    { name: 'Trailblazer', min: 100, perk: 'Early access — shop every drop before it goes public.' },
    { name: 'Rebel', min: 300, perk: 'A members-only colorway each drop.' },
    { name: 'Outlaw', min: 750, perk: 'Invites to Rebel & Clover events.' },
    { name: 'Legend', min: 1500, perk: 'Your name in the Legends roll and first pick of numbered pieces.' },
  ],
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

const base = env => String(env.SUPABASE_URL || '').replace(/\/+$/, '');
const ready = env => !!(env && env.SUPABASE_URL && env.SUPABASE_ANON_KEY);
const LABEL = { wallpaper: 'Phone wallpaper', printable: 'Printable art (high resolution)' };

/* Who is calling? Checks the Supabase sign-in token and returns the user, only if their email is verified. */
async function memberFromRequest(request, env) {
  if (!ready(env)) return null;
  const tok = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!tok || tok.length > 4000) return null;
  try {
    const r = await fetch(base(env) + '/auth/v1/user', { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + tok } });
    if (!r.ok) return null;
    const u = await r.json();
    if (!u || !u.id || !u.email || !(u.email_confirmed_at || u.confirmed_at)) return null;
    return u;
  } catch (e) { return null; }
}

function rankFor(points) {
  const R = RULES.RANKS;
  let i = 0;
  for (let k = 0; k < R.length; k++) if (points >= R[k].min) i = k;
  return { index: i, name: R[i].name, perk: R[i].perk, next: R[i + 1] ? { name: R[i + 1].name, min: R[i + 1].min, perk: R[i + 1].perk } : null };
}

async function catalog(context) {
  const res = await context.env.ASSETS.fetch(new URL('/', context.request.url));
  const m = (await res.text()).match(/<script id="rc-data" type="application\/json">([\s\S]*?)<\/script>/);
  const data = m ? JSON.parse(m[1]) : { products: [], assets: {} };
  return { products: data.products || [], byId: Object.fromEntries((data.products || []).map(p => [p.id, p])), assets: data.assets || {} };
}

function filesOf(session) {
  const md = (session && session.metadata) || {};
  return Object.keys(md).filter(k => /^dl\d+$/.test(k)).sort().flatMap(k => String(md[k]).split(',')).filter(f => /^[a-z0-9-]+--(wallpaper|printable)\.jpg$/.test(f));
}

async function stripeSessions(env, email) {
  const out = [];
  let after = '';
  for (let page = 0; page < 5; page++) {
    const q = 'checkout/sessions?status=complete&limit=100&customer_details[email]=' + encodeURIComponent(email) + (after ? '&starting_after=' + after : '');
    const res = await fetch('https://api.stripe.com/v1/' + q, { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error('stripe ' + res.status);
    out.push(...(d.data || []));
    if (!d.has_more || !d.data || !d.data.length) break;
    after = d.data[d.data.length - 1].id;
  }
  return out.filter(s => s.payment_status === 'paid');
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const q = new URL(request.url).searchParams;
  if (q.has('config')) {
    const providers = String(env.MEMBER_PROVIDERS || 'email').split(',').map(s => s.trim().toLowerCase()).filter(p => ['email', 'google', 'apple'].includes(p));
    return json(ready(env) ? { ready: true, url: base(env), anonKey: env.SUPABASE_ANON_KEY, providers } : { ready: false });
  }
  if (!ready(env)) return json({ error: 'Member accounts are not switched on yet.' }, 503);
  const user = await memberFromRequest(request, env);
  if (!user) return json({ error: 'Please sign in again.' }, 401);

  const email = String(user.email).toLowerCase();
  let sessions = [];
  if (env.STRIPE_SECRET_KEY) {
    try { sessions = await stripeSessions(env, email); } catch (e) { return json({ error: 'We could not load your orders right now. Please try again in a minute.' }, 502); }
  }
  const cat = await catalog(context);
  const orders = sessions.map(s => ({
    ref: s.client_reference_id || (s.metadata && s.metadata.order_ref) || '',
    date: s.created,
    total: (s.amount_total || 0) / 100,
    items: String((s.metadata && s.metadata.items) || '').split(' | ').filter(Boolean),
    files: filesOf(s).map(file => {
      const [id, kind] = file.replace(/\.jpg$/, '').split('--');
      const p = cat.byId[id];
      const url = `/api/download?session_id=${encodeURIComponent(s.id)}&file=${encodeURIComponent(file)}`;
      return { title: p ? p.title : id, label: LABEL[kind] || 'Download', image: p ? (cat.assets[p.image] || '') : '', url, open: url + '&inline=1' };
    }),
  }));
  const points = Math.floor(sessions.reduce((t, s) => t + (s.amount_subtotal || 0), 0) / 100 * RULES.POINTS_PER_DOLLAR);
  const now = Date.now();
  const early = cat.products.filter(p => p.earlyAccessUntil && Date.parse(p.earlyAccessUntil) > now).map(p => ({ id: p.id, until: p.earlyAccessUntil }));
  const earlyMin = RULES.EARLY_ACCESS_MIN_POINTS;

  return json({
    email,
    name: (user.user_metadata && (user.user_metadata.full_name || user.user_metadata.name)) || '',
    since: user.created_at || null,
    orders,
    points,
    rank: rankFor(points),
    ranksLive: RULES.LIVE,
    ranks: RULES.RANKS,
    pointsPerDollar: RULES.POINTS_PER_DOLLAR,
    early,
    earlyMin,
    earlyEligible: points >= earlyMin,
  });
}

export async function onRequestDelete({ request, env }) {
  if (!ready(env) || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: 'Account deletion is not switched on yet. Please contact us and we will delete it for you.' }, 503);
  const user = await memberFromRequest(request, env);
  if (!user) return json({ error: 'Please sign in again.' }, 401);
  const r = await fetch(base(env) + '/auth/v1/admin/users/' + encodeURIComponent(user.id), {
    method: 'DELETE',
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY },
  });
  if (!r.ok) { console.log('delete user failed', r.status); return json({ error: 'We could not delete your account right now. Please try again or contact us.' }, 502); }
  return json({ ok: true });
}
