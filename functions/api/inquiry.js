/* ================================================================
   REBEL & CLOVER — DESIGN STUDIO / CONTACT INQUIRIES
   (Cloudflare Pages Function)

   GET  /api/inquiry   → { ready }   (is email delivery switched on?)
   POST /api/inquiry   { name, email, topic, budget, message }
                       → emails the inquiry to Brian, reply-to = customer

   Switch it on in Cloudflare: Workers & Pages → rebel-and-clover →
   Settings → Variables and Secrets:
     RESEND_API_KEY  (Secret)     — from resend.com → API Keys
     INQUIRY_TO      (Plain text) — the inbox that should get inquiries
     INQUIRY_FROM    (optional)   — e.g. "Rebel & Clover <studio@rebelandclover.com>"
                                    once the domain is verified in Resend.
                                    Until then the default sender works, but
                                    only delivers to the email on the Resend account.
   ================================================================ */

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const TOPICS = ['Custom apparel', 'Collaboration', 'Art commission', 'Order help', 'Something else'];
const HOURLY_LIMIT = 5;

const clean = (s, max) =>
  String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
const oneLine = (s, max) => clean(s, max).replace(/\s+/g, ' ');

const ready = env => !!(env && env.RESEND_API_KEY && env.INQUIRY_TO);

/* simple per-visitor limit kept in Cloudflare's edge cache (no database needed) */
async function bump(request) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const hour = new Date().toISOString().slice(0, 13);
  const key = new Request(`https://inquiry-limit.internal/${encodeURIComponent(ip)}/${hour}`);
  const cache = caches.default;
  const hit = await cache.match(key);
  const n = hit ? Number(await hit.text()) || 0 : 0;
  if (n >= HOURLY_LIMIT) return false;
  await cache.put(key, new Response(String(n + 1), { headers: { 'cache-control': 'max-age=3600' } }));
  return true;
}

export async function onRequestGet({ env }) {
  return json({ ready: ready(env) });
}

export async function onRequestPost({ request, env }) {
  if (!ready(env)) return json({ error: 'The inquiry form is not switched on yet.' }, 503);

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Bad request.' }, 400); }

  // honeypot: real people never fill this hidden field
  if (clean(body.company, 200)) return json({ ok: true });

  const name = oneLine(body.name, 120);
  const email = oneLine(body.email, 200).toLowerCase();
  const topic = TOPICS.includes(body.topic) ? body.topic : 'Something else';
  const budget = oneLine(body.budget, 200);
  const message = clean(body.message, 5000);

  if (!name) return json({ error: 'Please add your name.' }, 400);
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i.test(email)) return json({ error: 'Please enter a valid email so we can reply.' }, 400);
  if (message.length < 10) return json({ error: 'Tell us a little more about what you have in mind.' }, 400);

  try { if (!(await bump(request))) return json({ error: 'Too many messages in a short time. Please try again later.' }, 429); } catch (e) { /* cache unavailable — let it through */ }

  const text = [
    `New ${topic.toLowerCase()} inquiry from rebelandclover.com`,
    '',
    `Name:   ${name}`,
    `Email:  ${email}`,
    `Topic:  ${topic}`,
    budget ? `Quantity / budget: ${budget}` : '',
    '',
    message,
    '',
    '— Reply to this email to answer them directly.',
  ].filter(x => x !== null).join('\n');

  let res;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.INQUIRY_FROM || 'Rebel & Clover <onboarding@resend.dev>',
        to: String(env.INQUIRY_TO).split(',').map(s => s.trim()).filter(Boolean),
        reply_to: email,
        subject: oneLine(`${topic} — ${name}`, 150),
        text,
      }),
    });
  } catch (e) {
    return json({ error: 'We could not send that right now. Please try again in a minute.' }, 502);
  }
  if (!res.ok) {
    console.log('resend error', res.status, (await res.text().catch(() => '')).slice(0, 300));
    return json({ error: 'We could not send that right now. Please try again in a minute.' }, 502);
  }
  return json({ ok: true });
}
