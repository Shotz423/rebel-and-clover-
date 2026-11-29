/* ================================================================
   REBEL & CLOVER — DIGITAL DOWNLOAD  (Cloudflare Pages Function)
   GET /api/download?session_id=cs_…&file=name.jpg[&inline=1]
   Checks with Stripe that the order is paid and includes that file,
   then sends the file (saved straight to the phone / computer).
   ================================================================ */
const text = (msg, status) => new Response(msg, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
const NICE = { wallpaper: 'Phone-Wallpaper', printable: 'Printable-Art' };
export async function onRequestGet({ request, env }) {
  if (!env.STRIPE_SECRET_KEY) return text('Downloads are not switched on yet.', 503);
  const q = new URL(request.url).searchParams;
  const sid = q.get('session_id') || '', file = q.get('file') || '';
  if (!/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(sid) || !/^[a-z0-9-]+--(wallpaper|printable)\.jpg$/.test(file)) return text('That download link is not valid.', 400);
  let s;
  try {
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions/' + sid, { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });
    s = await res.json();
    if (!res.ok) return text('We could not find that order.', 404);
  } catch (e) { return text('Could not reach the payment system. Please try again.', 502); }
  if (s.payment_status !== 'paid') return text('This order has not been paid yet.', 402);
  const md = s.metadata || {};
  const allowed = Object.keys(md).filter(k => /^dl\d+$/.test(k)).flatMap(k => String(md[k]).split(','));
  if (!allowed.includes(file)) return text('That file is not part of this order.', 403);
  const asset = await env.ASSETS.fetch(new URL('/digital/' + file, request.url));
  if (!asset.ok) return text('This file is being updated. Please try again shortly or contact us.', 404);
  const [id, kind] = file.replace(/\.jpg$/, '').split('--');
  const name = `Rebel-and-Clover-${id.replace(/^(art|wallpaper)-/, '')}-${NICE[kind] || kind}.jpg`;
  return new Response(asset.body, {
    headers: {
      'content-type': 'image/jpeg',
      'content-disposition': `${q.get('inline') ? 'inline' : 'attachment'}; filename="${name}"`,
      'cache-control': 'private, no-store',
      'x-robots-tag': 'noindex',
    },
  });
}
