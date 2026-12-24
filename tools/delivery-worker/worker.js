// Oswald's Diary checkout and delivery (Cloudflare Worker), served at https://buy.oswaldsdiary.com.
//
//   GET  /buy               starts a Stripe checkout for the PDF, EPUB and code. /buy?paperback=1 adds the paperback.
//   GET  /thanks            where Stripe sends the buyer after paying; opens their download page
//   GET  /d/<token>         the buyer's private download page (also linked in their email)
//   GET  /d/<token>/pdf     the files themselves (/pdf, /epub)
//   POST /stripe            Stripe webhook: delivers even if the buyer closes the browser after paying
//   POST /code  {code}      for the online half of the game, from oswaldsdiary.com only. The first call starts the year.
//   GET  /orders            list of orders for The Game Bureau, behind a password
//   GET  /status            which settings are in place (no values)
//
// Each paid order is saved once, gets one code, one email to the buyer and one notice to NOTIFY_TO.
//
// Settings on the Worker, none of them in this repo (README.md has the steps):
//   Binding  DB                     D1 database  oswald-orders (schema.sql)
//   Binding  FILES                  R2 bucket    oswald-book-files (private)
//   Secret   STRIPE_KEY             restricted key with Checkout Sessions: Write
//   Secret   STRIPE_WEBHOOK_SECRET  whsec_...
//   Secret   RESEND_KEY             re_...
//   Secret   ORDERS_PASSWORD        password for /orders (any user name)
//   Variable BASE_URL, MAIL_FROM, NOTIFY_TO   optional, defaults below
//
// While STRIPE_KEY is a test key, anyone could "pay" with Stripe's public test card, so test orders only ever get
// the stand-in files (TEST-...). Once the key is a live one, test orders and their codes stop working.

const PRICE = 2499;            // cents; also shown on the buy page
const PAPERBACK = 2299;        // cents, added to PRICE
const MAX_DOWNLOADS = 20;      // per order, both files together
const PRODUCT = 'oswalds-diary'; // the Stripe account sells other things too: only sessions marked with this are ours
const SITE = 'https://oswaldsdiary.com';
const CONTACT = 'jack@oswaldsdiary.com';
const FILES = {
  pdf: { key: 'oswalds-diary.pdf', name: "Oswalds-Diary.pdf", type: 'application/pdf', label: 'Download the PDF', about: 'To read on a screen or print at home.' },
  epub: { key: 'oswalds-diary.epub', name: "Oswalds-Diary.epub", type: 'application/epub+zip', label: 'Download the EPUB', about: 'For Apple Books, Kindle and other e-readers.' },
};
const ORIGINS = /^https:\/\/(www\.)?oswaldsdiary\.com$/;

const base = (env) => env.BASE_URL || 'https://buy.oswaldsdiary.com';
const isLive = (env) => /^(sk|rk)_live_/.test(env.STRIPE_KEY || '');
const now = () => new Date().toISOString();
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const longDate = (iso) => new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Chicago' });

// ---------- small helpers ----------

function randomString(alphabet, length) {
  let out = '';
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length))) {
      if (b < 256 - (256 % alphabet.length) && out.length < length) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}
const newToken = () => randomString('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 32);
function newCode() { // no 0/O, 1/I/L, so it can be read off a printed page
  const s = randomString('23456789ABCDEFGHJKMNPQRSTUVWXYZ', 8);
  return `LHO-${s.slice(0, 4)}-${s.slice(4)}`;
}
function tidyCode(v) {
  const s = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^LHO/, '');
  return s.length === 8 ? `LHO-${s.slice(0, 4)}-${s.slice(4)}` : '';
}
async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const d = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
// Counts one request and says whether this address is over the limit for the hour.
async function tooMany(env, req, what, limit) {
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  const hour = now().slice(0, 13);
  const key = `${hour}|${what}|${(await hmacHex(hour, ip)).slice(0, 32)}`;
  const row = await env.DB.prepare('INSERT INTO hits (key, n) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET n = n + 1 RETURNING n').bind(key).first();
  if (row.n === 1) await env.DB.prepare('DELETE FROM hits WHERE key < ?').bind(hour).run();
  return row.n > limit;
}

// ---------- Stripe ----------

async function stripe(env, method, path, params) {
  const r = await fetch('https://api.stripe.com/v1/' + path, {
    method,
    headers: { authorization: `Bearer ${env.STRIPE_KEY}`, 'stripe-version': '2026-12-16.endive', 'content-type': 'application/x-www-form-urlencoded' },
    body: params ? new URLSearchParams(params).toString() : undefined,
  });
  const o = await r.json();
  if (!r.ok) throw new Error(`stripe ${r.status}: ${(o.error && o.error.message) || ''}`.slice(0, 300));
  return o;
}

async function buy(env, req, url) {
  if (!env.STRIPE_KEY) return page('Not on sale yet', `<p>Oswald&rsquo;s Diary isn&rsquo;t on sale yet.</p><p><a href="${SITE}">Back to oswaldsdiary.com</a></p>`, 503);
  if (await tooMany(env, req, 'buy', 30)) return page('Too many tries', '<p>Please wait an hour and try again.</p>', 429);
  const paperback = url.searchParams.get('paperback') === '1';
  const p = {
    mode: 'payment',
    success_url: base(env) + '/thanks?session_id={CHECKOUT_SESSION_ID}',
    cancel_url: SITE + '/',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(PRICE),
    'line_items[0][price_data][product_data][name]': "Oswald's Diary (PDF and EPUB)",
    'line_items[0][price_data][product_data][description]': 'Both files to download, plus one code for the online half of the game.',
    'metadata[product]': PRODUCT,
    'metadata[paperback]': paperback ? '1' : '0',
    'payment_intent_data[description]': "Oswald's Diary" + (paperback ? ' with paperback' : ''),
    'payment_intent_data[statement_descriptor_suffix]': 'OSWALDS DIARY',
    'payment_intent_data[metadata][product]': PRODUCT,
    'custom_text[submit][message]': 'Your code for the online half of the game is good for one year from first use.',
    'branding_settings[display_name]': "Oswald's Diary",
    'branding_settings[background_color]': '#0b120d',
    'branding_settings[button_color]': '#8a3f1c',
    'branding_settings[border_style]': 'rectangular',
  };
  if (paperback) {
    p['line_items[1][quantity]'] = '1';
    p['line_items[1][price_data][currency]'] = 'usd';
    p['line_items[1][price_data][unit_amount]'] = String(PAPERBACK);
    p['line_items[1][price_data][product_data][name]'] = 'Paperback add-on';
    p['line_items[1][price_data][product_data][description]'] = 'Printed copy, mailed to a US address. Shipping included.';
    p['shipping_address_collection[allowed_countries][0]'] = 'US';
  }
  const session = await stripe(env, 'POST', 'checkout/sessions', p);
  return new Response(null, { status: 303, headers: { location: session.url, 'cache-control': 'no-store' } });
}

// Saves the order if it is paid and ours. Safe to call many times for the same session.
// Returns { order }, or { pending: true } while the money is still on its way, or {} for anything else.
async function recordOrder(env, sessionId) {
  const s = await stripe(env, 'GET', 'checkout/sessions/' + sessionId);
  if (!s.metadata || s.metadata.product !== PRODUCT) return {};
  if (s.status !== 'complete') return {};
  if (s.payment_status !== 'paid') return { pending: true };

  const buyer = s.customer_details || {};
  const ship = (s.collected_information && s.collected_information.shipping_details) || {};
  const a = ship.address || {};
  const address = s.metadata.paperback === '1'
    ? [ship.name, a.line1, a.line2, [a.city, a.state].filter(Boolean).join(', ') + ' ' + (a.postal_code || ''), a.country].filter(Boolean).join('\n')
    : '';
  const find = () => env.DB.prepare('SELECT * FROM orders WHERE session_id = ?').bind(s.id).first();
  let order = await find();
  for (let i = 0; !order && i < 3; i++) { // more than one try only if a random code was already taken
    await env.DB.prepare(`INSERT OR IGNORE INTO orders
        (session_id, payment_intent, token, code, email, name, paperback, address, amount, livemode, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(s.id, s.payment_intent || '', newToken(), newCode(), buyer.email || '', buyer.name || ship.name || '',
        s.metadata.paperback === '1' ? 1 : 0, address, s.amount_total, s.livemode ? 1 : 0, now()).run();
    order = await find();
  }
  if (!order) throw new Error('order not saved');
  return { order };
}

async function thanks(env, url, ctx) {
  const id = url.searchParams.get('session_id') || '';
  if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(id)) return notFound();
  let result;
  try { result = await recordOrder(env, id); } catch (e) {
    console.error('thanks', e.message);
    return page('One moment', `<p>We couldn&rsquo;t open your download page just now. If you paid, you haven&rsquo;t lost anything: we&rsquo;ll email you the link.</p><p>You can also reload this page. If nothing arrives, write to <a href="mailto:${CONTACT}">${CONTACT}</a>.</p>`, 502);
  }
  if (result.pending) return page('Payment on its way', '<p>Your payment hasn&rsquo;t cleared yet. We&rsquo;ll email your downloads and your code as soon as it does.</p>');
  if (!result.order) return notFound();
  ctx.waitUntil(sendEmails(env, result.order).catch((e) => console.error('email', e.message))); // the webhook retries it
  return new Response(null, { status: 303, headers: { location: `${base(env)}/d/${result.order.token}`, 'cache-control': 'no-store' } });
}

async function webhook(env, req) {
  const body = await req.text();
  const parts = (req.headers.get('stripe-signature') || '').split(',').map((x) => x.trim().split('='));
  const t = (parts.find((x) => x[0] === 't') || [])[1] || '';
  if (!env.STRIPE_WEBHOOK_SECRET || Math.abs(Date.now() / 1000 - Number(t)) > 300) return new Response('bad signature', { status: 400 });
  const want = await hmacHex(env.STRIPE_WEBHOOK_SECRET, `${t}.${body}`);
  if (!parts.some((x) => x[0] === 'v1' && same(x[1] || '', want))) return new Response('bad signature', { status: 400 });

  const event = JSON.parse(body);
  const o = event.data.object;
  // Any error below becomes a 500, and Stripe sends the event again later.
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (o.metadata && o.metadata.product === PRODUCT) {
      const { order } = await recordOrder(env, o.id);
      if (order) await sendEmails(env, order);
    }
  } else if (event.type === 'charge.refunded' && o.refunded && o.payment_intent) { // refunded = in full
    await env.DB.prepare('UPDATE orders SET refunded_at = ? WHERE payment_intent = ? AND refunded_at IS NULL').bind(now(), o.payment_intent).run();
  }
  return new Response('ok');
}

// ---------- email ----------

// The key makes Resend drop a repeat, so the webhook and the thank-you page can both ask for the same email.
async function sendMail(env, key, to, subject, text, html) {
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_KEY}`, 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify({ from: env.MAIL_FROM || "Oswald's Diary <jack@oswaldsdiary.com>", to: [to], reply_to: CONTACT, subject, text, html }),
  });
  if (!r.ok) throw new Error(`email ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

async function sendEmails(env, order) {
  const link = `${base(env)}/d/${order.token}`;
  const test = order.livemode ? '' : 'TEST: ';
  if (!order.emailed_at) {
    const mailed = order.paperback ? `Your paperback will be mailed separately to:\n${order.address}` : '';
    await sendMail(env, 'buyer-' + order.session_id, order.email, test + "Your copy of Oswald's Diary",
      [`Thank you for buying Oswald's Diary. Your PDF and EPUB are ready to download here:`, link,
        `Your code: ${order.code}`,
        'It opens the online half of the game, and it is good for one year from the first time you use it. Downloading the files does not start the year.',
        mailed, 'Keep this email. The download link is yours, so please don\'t pass it on.', `Questions: ${CONTACT}`].filter(Boolean).join('\n\n'),
      `<div style="font-family:Georgia,serif;font-size:17px;line-height:1.55;color:#1c211d;max-width:560px">
<h1 style="font-size:24px;margin:0 0 14px">Your copy of Oswald&rsquo;s Diary</h1>
<p>Thank you for buying the book. Your PDF and EPUB are ready.</p>
<p style="margin:22px 0"><a href="${esc(link)}" style="background:#8a3f1c;color:#ffffff;padding:14px 22px;text-decoration:none;display:inline-block">Open your download page</a></p>
<p>Your code:<br><strong style="font-family:'Courier New',monospace;font-size:22px">${esc(order.code)}</strong></p>
<p>It opens the online half of the game, and it&rsquo;s good for one year from the first time you use it. Downloading the files doesn&rsquo;t start the year.</p>
${mailed ? `<p>${esc(mailed).replace(/\n/g, '<br>')}</p>` : ''}
<p>Keep this email. The download link is yours, so please don&rsquo;t pass it on.</p>
<p>Questions: <a href="mailto:${CONTACT}">${CONTACT}</a></p></div>`);
    await env.DB.prepare('UPDATE orders SET emailed_at = ? WHERE session_id = ?').bind(now(), order.session_id).run();
  }
  if (!order.notified_at) {
    const lines = [`$${(order.amount / 100).toFixed(2)}, ${order.paperback ? 'PDF, EPUB and PAPERBACK TO MAIL' : 'PDF and EPUB'}`,
      `Buyer: ${order.name} <${order.email}>`, `Code: ${order.code}`, order.address && `Mail the paperback to:\n${order.address}`,
      `Their download page: ${link}`, `All orders: ${base(env)}/orders`].filter(Boolean).join('\n\n');
    await sendMail(env, 'notice-' + order.session_id, env.NOTIFY_TO || CONTACT,
      `${test}Oswald's Diary order${order.paperback ? ' with paperback' : ''}: ${order.email}`, lines, `<p>${esc(lines).replace(/\n/g, '<br>')}</p>`);
    await env.DB.prepare('UPDATE orders SET notified_at = ? WHERE session_id = ?').bind(now(), order.session_id).run();
  }
}

// ---------- download page ----------

const usable = (env, order) => !!order && !order.refunded_at && !!order.livemode === isLive(env);
const expired = (order) => !!order.expires_at && order.expires_at <= now();
const orderByToken = (env, token) => env.DB.prepare('SELECT * FROM orders WHERE token = ?').bind(token).first();
const askJack = `Write to <a href="mailto:${CONTACT}">${CONTACT}</a> if you need a hand.`;

async function downloadPage(env, token) {
  const o = await orderByToken(env, token);
  if (!usable(env, o)) return notFound();
  const left = MAX_DOWNLOADS - o.downloads;
  const year = !o.first_used_at ? 'It&rsquo;s good for one year from the first time you use it. Downloading the files doesn&rsquo;t start the year.'
    : expired(o) ? `It expired on ${longDate(o.expires_at)}.` : `It&rsquo;s good until ${longDate(o.expires_at)}.`;
  const files = expired(o)
    ? `<p>Downloads stopped when your code expired. Any files you already saved are yours to keep.</p>`
    : left <= 0 ? `<p>This page has reached its limit of ${MAX_DOWNLOADS} downloads. ${askJack}</p>`
      : Object.entries(FILES).map(([k, f]) => `<div class="file"><a class="button" href="/d/${token}/${k}">${f.label}</a><p>${f.about}</p></div>`).join('')
        + `<p class="small">Save both files somewhere safe. This page allows ${left} more download${left === 1 ? '' : 's'}.</p>`;
  return page('Your diary is ready', `${o.livemode ? '' : '<p class="test">Test order. The files are stand-ins.</p>'}
<p>Thank you for buying the book. We also emailed a link to this page to <strong>${esc(o.email)}</strong>.</p>
<section>${files}</section>
<section><h2>Your code</h2><p class="code">${esc(o.code)}</p><p>It opens the online half of the game. ${year}</p></section>
${o.paperback ? `<section><h2>Your paperback</h2><p>It will be mailed separately to:</p><p class="address">${esc(o.address).replace(/\n/g, '<br>')}</p><p>Wrong address? Write to <a href="mailto:${CONTACT}">${CONTACT}</a> right away.</p></section>` : ''}
<p class="small">Questions: <a href="mailto:${CONTACT}">${CONTACT}</a></p>`);
}

async function download(env, req, token, kind) {
  const f = FILES[kind];
  const o = await orderByToken(env, token);
  if (!usable(env, o)) return notFound();
  if (expired(o)) return downloadPage(env, token);
  const file = await env.FILES.get((o.livemode ? '' : 'TEST-') + f.key);
  if (!file) {
    console.error('missing file', f.key);
    return page('File not ready', `<p>That file isn&rsquo;t available right now. ${askJack}</p>`, 503);
  }
  if (req.method === 'GET') {
    const ok = await env.DB.prepare('UPDATE orders SET downloads = downloads + 1 WHERE token = ? AND downloads < ? RETURNING downloads').bind(token, MAX_DOWNLOADS).first();
    if (!ok) { await file.body.cancel(); return downloadPage(env, token); }
  }
  if (req.method === 'HEAD') await file.body.cancel();
  return new Response(req.method === 'HEAD' ? null : file.body, {
    headers: { 'content-type': f.type, 'content-length': String(file.size), 'content-disposition': `attachment; filename="${f.name}"`, ...PRIVATE },
  });
}

// ---------- the code, for the online half of the game ----------

async function useCode(env, req) {
  const origin = req.headers.get('origin') || '';
  if (!ORIGINS.test(origin)) return Response.json({ error: 'forbidden' }, { status: 403 });
  const headers = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'content-type', vary: 'origin', 'cache-control': 'no-store' };
  if (req.method === 'OPTIONS') return new Response(null, { headers });
  const code = tidyCode((await req.json().catch(() => ({}))).code);
  const find = () => env.DB.prepare('SELECT * FROM orders WHERE code = ?').bind(code).first();
  let o = code ? await find() : null;
  if (!usable(env, o)) {
    if (await tooMany(env, req, 'code', 30)) return Response.json({ ok: false, reason: 'too many tries' }, { status: 429, headers });
    return Response.json({ ok: false, reason: 'unknown' }, { status: 404, headers });
  }
  if (!o.first_used_at) {
    const start = new Date(), end = new Date(start);
    end.setUTCFullYear(end.getUTCFullYear() + 1);
    await env.DB.prepare('UPDATE orders SET first_used_at = ?, expires_at = ? WHERE code = ? AND first_used_at IS NULL').bind(start.toISOString(), end.toISOString(), code).run();
    o = await find();
  }
  if (expired(o)) return Response.json({ ok: false, reason: 'expired', expires: o.expires_at }, { status: 403, headers });
  return Response.json({ ok: true, expires: o.expires_at }, { headers });
}

// ---------- orders list ----------

async function orders(env, req) {
  const ask = () => new Response('Password needed.', { status: 401, headers: { 'www-authenticate': 'Basic realm="Orders", charset="UTF-8"', ...PRIVATE } });
  let given = '';
  try { given = atob((req.headers.get('authorization') || '').replace(/^Basic /, '')).replace(/^[^:]*:/, ''); } catch (e) { return ask(); }
  if (!env.ORDERS_PASSWORD || !given) return ask();
  if (!same(await hmacHex('orders', given), await hmacHex('orders', env.ORDERS_PASSWORD))) {
    if (await tooMany(env, req, 'orders', 20)) return page('Too many tries', '<p>Please wait an hour and try again.</p>', 429);
    return ask();
  }
  const { results } = await env.DB.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 500').all();
  const rows = results.map((o) => `<section><h2>${o.livemode ? '' : 'TEST. '}${longDate(o.created_at)}, $${(o.amount / 100).toFixed(2)}${o.paperback ? ', with paperback' : ''}${o.refunded_at ? ', REFUNDED' : ''}</h2>
<p>${esc(o.name)}, ${esc(o.email)}<br>Code <strong>${esc(o.code)}</strong>, ${o.expires_at ? (expired(o) ? 'expired ' : 'good until ') + longDate(o.expires_at) : 'not used yet'}<br>${o.downloads} download${o.downloads === 1 ? '' : 's'}${o.emailed_at ? '' : '. EMAIL NOT SENT'}. <a href="/d/${o.token}">Download page</a></p>
${o.address ? `<p class="address">${esc(o.address).replace(/\n/g, '<br>')}</p>` : ''}</section>`).join('');
  return page('Orders', rows || '<p>No orders yet.</p>');
}

// ---------- pages ----------

const PRIVATE = { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex', 'x-content-type-options': 'nosniff' };
const notFound = () => page('Nothing here', `<p>This link doesn&rsquo;t open anything. If you bought the book, use the link in your email. ${askJack}</p>`, 404);

function page(title, body, status = 200) {
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Oswald's Diary</title><meta name="robots" content="noindex"><meta name="theme-color" content="#060a07">
<link rel="icon" href="${SITE}/favicon.ico?v=2">
<link href="https://fonts.googleapis.com/css2?family=Special+Elite&family=Playfair+Display:wght@700&family=Source+Serif+4:opsz,wght@8..60,400;8..60,600&display=swap" rel="stylesheet">
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
body { min-height: 100vh; color: #cfd2c6; font: 1.1875rem/1.6 "Source Serif 4", Georgia, serif; padding: 28px 20px 48px;
  background: linear-gradient(rgba(6,10,7,.72), rgba(6,10,7,.86)), #060a07 url("${SITE}/assets/pirates-alley-night.jpg") center / cover fixed; }
main { max-width: 640px; margin: 0 auto; }
a { color: inherit; text-underline-offset: 3px; }
:focus-visible { outline: 2px solid #a7b2a8; outline-offset: 4px; }
.home { font: 700 1.5rem/1.2 "Playfair Display", Georgia, serif; }
.home a { text-decoration: none; }
.home span { font: 400 .9em "Special Elite", "Courier New", monospace; color: #c8743f; }
h1 { font: 700 clamp(2rem, 1.5rem + 2vw, 2.8rem)/1.1 "Playfair Display", Georgia, serif; margin: 2rem 0 1rem; }
h2 { font: 400 1.125rem/1.4 "Special Elite", "Courier New", monospace; color: #8fa596; margin-bottom: .5rem; }
main > p { margin-bottom: 1rem; }
section { margin: 1.4rem 0; padding: 1.4rem; background: rgba(6,10,7,.78); border: 1px solid rgba(143,165,150,.3); border-radius: 3px; }
section p + p { margin-top: .6rem; }
.file { margin-bottom: 1.3rem; text-align: center; }
.button { display: block; padding: 17px 16px 14px; background: #8a3f1c; border: 1px solid #a04c26; border-radius: 2px; color: #fff;
  font: 1.125rem/1.3 "Special Elite", "Courier New", monospace; text-decoration: none; }
.button:hover { background: #9a4722; }
.file p { margin-top: .4rem; }
.code { font: 1.7rem/1.3 "Special Elite", "Courier New", monospace; color: #fff; letter-spacing: .04em; white-space: nowrap; }
.address { padding-left: 1rem; border-left: 2px solid #8fa596; }
.small { font-size: 1.0625rem; color: #a9ae9f; }
.test { color: #c8743f; }
</style></head><body><main><p class="home"><a href="${SITE}">Oswald&rsquo;s <span>Diary</span></a></p><h1>${title}</h1>${body}</main></body></html>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', ...PRIVATE } });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const get = req.method === 'GET' || req.method === 'HEAD';
    try {
      if (path === '/' && get) return Response.redirect(SITE + '/', 302);
      if (path === '/buy' && req.method === 'GET') return await buy(env, req, url);
      if (path === '/thanks' && req.method === 'GET') return await thanks(env, url, ctx);
      if (path === '/stripe' && req.method === 'POST') return await webhook(env, req);
      if (path === '/code' && (req.method === 'POST' || req.method === 'OPTIONS')) return await useCode(env, req);
      if (path === '/orders' && req.method === 'GET') return await orders(env, req);
      if (path === '/status' && req.method === 'GET') {
        return Response.json({ mode: env.STRIPE_KEY ? (isLive(env) ? 'live' : 'test') : 'no Stripe key', webhook: !!env.STRIPE_WEBHOOK_SECRET,
          resend: !!env.RESEND_KEY, ordersPassword: !!env.ORDERS_PASSWORD, database: !!env.DB, files: !!env.FILES });
      }
      const m = path.match(/^\/d\/([A-Za-z0-9]{32})(?:\/(pdf|epub))?$/);
      if (m && get) return m[2] ? await download(env, req, m[1], m[2]) : await downloadPage(env, m[1]);
    } catch (e) {
      console.error(path, e.message);
      return page('Something went wrong', `<p>Please try again in a minute. ${askJack}</p>`, 500);
    }
    return notFound();
  },
};
