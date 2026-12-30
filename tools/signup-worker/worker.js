// Oswald's Diary newsletter signup (Cloudflare Worker). One list: news now and then, and the release notice.
// Version 2 (2026-12-30, Kevin: one signup instead of two). Signups saved before version 2 have no "list" field:
// they were promised one release email only, so the first newsletter to them must say why they're getting it.
// Same method as the Boring Ass Books newsletter
// (KevinKolb/boring-ass-books, tools/media-worker/worker.js, "Newsletter (2026-12-13)"), in a Worker of its own.
//
//   POST /signup  {email, company}   from https://oswaldsdiary.com only. "company" is a hidden field only bots fill in.
//   GET  /status                     is it set up, and the last email problem (no addresses or keys in it)
//
// Each new signup:
//   1. is saved in the private R2 bucket as signups/<hash>.json (the backup list, so none are lost),
//   2. is added to Resend Contacts (the sending list; the release notice goes out from Resend as a Broadcast,
//      which handles the unsubscribe link),
//   3. gets one short confirmation email,
//   4. sends a notice to NOTIFY_TO (jack@oswaldsdiary.com).
// Signing up again with the same address changes nothing and sends nothing.
//
// Settings on the Worker (Settings > Variables and Secrets), nothing of this is in the repo:
//   Binding  SIGNUPS     R2 bucket  oswald-signups (private)
//   Secret   RESEND_KEY  Resend API key (re_...)
//   Variable MAIL_FROM   optional, default  Oswald's Diary <jack@oswaldsdiary.com>  (the domain must be verified in Resend)
//   Variable NOTIFY_TO   optional, default  jack@oswaldsdiary.com

const ORIGINS = /^https:\/\/(www\.)?oswaldsdiary\.com$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const PER_HOUR = 30; // signups accepted from one network address per hour (a family on one Wi-Fi fits)

function cors(req) {
  const o = req.headers.get('origin') || '';
  return {
    'access-control-allow-origin': ORIGINS.test(o) ? o : 'https://oswaldsdiary.com',
    'access-control-allow-methods': 'POST, GET, OPTIONS',
    'access-control-allow-headers': 'content-type',
    vary: 'origin',
  };
}
const json = (req, o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors(req), 'content-type': 'application/json' } });

async function sha(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
function cleanEmail(v) {
  const e = String(v || '').trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : '';
}
async function readJson(req) { try { return await req.json(); } catch (e) { return {}; } }

async function sendMail(env, to, subject, text, html) {
  const from = env.MAIL_FROM || "Oswald's Diary <jack@oswaldsdiary.com>";
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject, text, html }),
  });
  if (!r.ok) throw new Error('email ' + r.status + ': ' + (await r.text()).slice(0, 200));
}
async function note(env, msg) {
  console.log('signup', msg);
  await env.SIGNUPS.put('status/last-error.json', JSON.stringify({ at: new Date().toISOString(), error: msg }),
    { httpMetadata: { contentType: 'application/json' } });
}

async function tooMany(env, req) {
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  const key = 'rate/' + new Date().toISOString().slice(0, 13) + '/' + (await sha('ip|' + ip));
  const o = await env.SIGNUPS.get(key);
  const n = o ? parseInt(await o.text(), 10) || 0 : 0;
  if (n >= PER_HOUR) return true;
  await env.SIGNUPS.put(key, String(n + 1));
  return false;
}

async function signup(env, req) {
  if (!ORIGINS.test(req.headers.get('origin') || '')) return json(req, { error: 'forbidden' }, 403);
  const b = await readJson(req);
  if (b.company) return json(req, { ok: true });                 // bot
  const email = cleanEmail(b.email);
  if (!email) return json(req, { error: 'Address not valid.' }, 400);
  if (await tooMany(env, req)) return json(req, { error: 'Too many attempts. Try again later.' }, 429);

  const key = 'signups/' + (await sha('od|' + email)) + '.json';
  const old = await env.SIGNUPS.get(key);
  if (old) return json(req, { ok: true });                       // already on the list
  const rec = { email, at: new Date().toISOString(), country: (req.cf && req.cf.country) || '', list: 'news-and-release' };
  await env.SIGNUPS.put(key, JSON.stringify(rec), { httpMetadata: { contentType: 'application/json' } });

  if (!env.RESEND_KEY) { await note(env, 'RESEND_KEY not set: saved, no emails sent'); return json(req, { ok: true }); }
  try {
    const r = await fetch('https://api.resend.com/contacts', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email, unsubscribed: false }),
    });
    if (!r.ok && r.status !== 409) await note(env, 'contact ' + r.status + ': ' + (await r.text()).slice(0, 300));
  } catch (e) { await note(env, 'contact: ' + String(e.message || e).slice(0, 300)); }
  try {
    await sendMail(env, email, "You're on the list: Oswald's Diary",
      "You're on the list\n\nThanks for joining the Oswald's Diary newsletter. You'll get news now and then, and an email when the book is out. Every email has a link to unsubscribe.\n\nhttps://oswaldsdiary.com\n\nQuestions: jack@oswaldsdiary.com",
      "<h1 style=\"font-size:22px;margin:0 0 12px\">You&rsquo;re on the list</h1><p>Thanks for joining the <em>Oswald&rsquo;s Diary</em> newsletter. You&rsquo;ll get news now and then, and an email when the book is out. Every email has a link to unsubscribe.</p><p><a href=\"https://oswaldsdiary.com\">oswaldsdiary.com</a></p><p>Questions: jack@oswaldsdiary.com</p>");
  } catch (e) { await note(env, 'confirmation: ' + String(e.message || e).slice(0, 300)); }
  try {
    await sendMail(env, env.NOTIFY_TO || 'jack@oswaldsdiary.com', "Oswald's Diary signup: " + email,
      'New newsletter signup on oswaldsdiary.com\n\nEmail: ' + email + '\nTime: ' + rec.at + '\nCountry: ' + (rec.country || 'unknown'),
      '<p>New newsletter signup on oswaldsdiary.com</p><p>Email: ' + email.replace(/[<>&"]/g, '') + '<br>Time: ' + rec.at + '<br>Country: ' + (rec.country || 'unknown') + '</p>');
  } catch (e) { await note(env, 'notice: ' + String(e.message || e).slice(0, 300)); }
  return json(req, { ok: true });
}

async function status(env, req) {
  const o = await env.SIGNUPS.get('status/last-error.json');
  return json(req, { ok: true, version: 2, resend: !!env.RESEND_KEY, bucket: !!env.SIGNUPS, lastError: o ? await o.json().catch(() => null) : null });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    try {
      if (url.pathname === '/signup' && req.method === 'POST') return await signup(env, req);
      if (url.pathname === '/status' && req.method === 'GET') return await status(env, req);
    } catch (e) { return json(req, { error: 'failed' }, 500); }
    return json(req, { error: 'not found' }, 404);
  },
};
