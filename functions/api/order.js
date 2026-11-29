/* ================================================================
   REBEL & CLOVER — ORDER DOWNLOADS  (Cloudflare Pages Function)
   GET /api/order?session_id=cs_…   → the downloads for that paid order
   GET /api/order?email=you@x.com   → downloads for every paid order with that email
   Uses the same Stripe key as checkout (STRIPE_SECRET_KEY).
   ================================================================ */
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const LABEL = { wallpaper: 'Phone wallpaper', printable: 'Printable art (high resolution)' };

async function stripe(env, path) {
  const res = await fetch('https://api.stripe.com/v1/' + path, { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) { console.log('Stripe error', res.status, out && out.error && out.error.message); throw new Error('stripe'); }
  return out;
}
function filesOf(session) {
  const md = (session && session.metadata) || {};
  return Object.keys(md).filter(k => /^dl\d+$/.test(k)).sort().flatMap(k => String(md[k]).split(',')).filter(f => /^[a-z0-9-]+--(wallpaper|printable)\.jpg$/.test(f));
}
async function catalog(context) {
  const res = await context.env.ASSETS.fetch(new URL('/', context.request.url));
  const m = (await res.text()).match(/<script id="rc-data" type="application\/json">([\s\S]*?)<\/script>/);
  const data = m ? JSON.parse(m[1]) : { products: [], assets: {} };
  return { byId: Object.fromEntries((data.products || []).map(p => [p.id, p])), assets: data.assets || {} };
}
function describe(session, cat) {
  return filesOf(session).map(file => {
    const [id, kind] = file.replace(/\.jpg$/, '').split('--');
    const p = cat.byId[id];
    const base = `/api/download?session_id=${encodeURIComponent(session.id)}&file=${encodeURIComponent(file)}`;
    return { file, title: p ? p.title : id, label: LABEL[kind] || 'Download', image: p ? (cat.assets[p.image] || '') : '', url: base, open: base + '&inline=1' };
  });
}
export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.STRIPE_SECRET_KEY) return json({ error: 'Downloads are not switched on yet.' }, 503);
  const q = new URL(request.url).searchParams;
  const sid = q.get('session_id') || '';
  const email = (q.get('email') || '').trim().toLowerCase();
  try {
    const cat = await catalog(context);
    if (sid) {
      if (!/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(sid)) return json({ error: 'That order link is not valid.' }, 400);
      const s = await stripe(env, 'checkout/sessions/' + sid);
      if (s.payment_status !== 'paid') return json({ paid: false, ref: s.client_reference_id || '' });
      return json({ paid: true, orders: [{ ref: s.client_reference_id || '', files: describe(s, cat) }] });
    }
    if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/.test(email)) return json({ error: 'Please enter the email you used at checkout.' }, 400);
    const list = await stripe(env, 'checkout/sessions?status=complete&limit=100&customer_details[email]=' + encodeURIComponent(email));
    const orders = (list.data || []).filter(s => s.payment_status === 'paid' && filesOf(s).length)
      .map(s => ({ ref: s.client_reference_id || '', date: s.created, files: describe(s, cat) }));
    return json({ paid: true, orders });
  } catch (e) {
    return json({ error: 'We could not look up that order right now. Please try again in a minute.' }, 502);
  }
}
