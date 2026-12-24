// Oswald's Diary release signup (Cloudflare Worker). Same method as the Boring Ass Books newsletter
// (KevinKolb/boring-ass-books, tools/media-worker/worker.js, "Newsletter (2026-12-13)"), in a Worker of its own.
//
//   POST /signup  {email, company}   from https://oswaldsdiary.com only. "company" is a hidden field only bots fill in.
//   POST /newsletter  {email, company}   same rules, for Jack's weekly newsletter (page: /newsletter/). A separate list.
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
// Each newsletter signup is saved as newsletter/<hash>.json and joins the Resend segment and topic "The 1963 File".
// The Worker makes both the first time and remembers their ids in status/newsletter-ids.json.
// Every issue is a Resend Broadcast to that segment WITH that topic set, so leaving the newsletter
// does not cancel the release notice. Release signups never go on the newsletter list: they were promised one email.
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
  const rec = { email, at: new Date().toISOString(), country: (req.cf && req.cf.country) || '' };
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
      "You're on the list\n\nThanks for signing up. We'll email you once, when Oswald's Diary is out.\n\nhttps://oswaldsdiary.com\n\nQuestions: jack@oswaldsdiary.com",
      "<h1 style=\"font-size:22px;margin:0 0 12px\">You&rsquo;re on the list</h1><p>Thanks for signing up. We&rsquo;ll email you once, when <em>Oswald&rsquo;s Diary</em> is out.</p><p><a href=\"https://oswaldsdiary.com\">oswaldsdiary.com</a></p><p>Questions: jack@oswaldsdiary.com</p>");
  } catch (e) { await note(env, 'confirmation: ' + String(e.message || e).slice(0, 300)); }
  try {
    await sendMail(env, env.NOTIFY_TO || 'jack@oswaldsdiary.com', "Oswald's Diary signup: " + email,
      'New release signup on oswaldsdiary.com\n\nEmail: ' + email + '\nTime: ' + rec.at + '\nCountry: ' + (rec.country || 'unknown'),
      '<p>New release signup on oswaldsdiary.com</p><p>Email: ' + email.replace(/[<>&"]/g, '') + '<br>Time: ' + rec.at + '<br>Country: ' + (rec.country || 'unknown') + '</p>');
  } catch (e) { await note(env, 'notice: ' + String(e.message || e).slice(0, 300)); }
  return json(req, { ok: true });
}

// ---- Newsletter ----
const NEWS = 'The 1963 File';
const NEWS_IDS = 'status/newsletter-ids.json';

async function resend(env, method, path, body, okStatuses = []) {
  const r = await fetch('https://api.resend.com' + path, {
    method,
    headers: { authorization: `Bearer ${env.RESEND_KEY}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok && !okStatuses.includes(r.status)) throw new Error(`${method} ${path.split('/')[1]} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json().catch(() => ({}));
}
async function findOrMake(env, kind, body) {
  const list = await resend(env, 'GET', `/${kind}?limit=100`);
  const hit = (list.data || []).find((x) => x.name === body.name);
  return hit ? hit.id : (await resend(env, 'POST', `/${kind}`, body)).id;
}
async function newsIds(env) {
  const o = await env.SIGNUPS.get(NEWS_IDS);
  if (o) return o.json();
  const ids = {
    segment: await findOrMake(env, 'segments', { name: NEWS }),
    topic: await findOrMake(env, 'topics', { name: NEWS, default_subscription: 'opt_out', visibility: 'private',
      description: "Jack Martin's weekly letter about 1963." }),
  };
  if (!ids.segment || !ids.topic) throw new Error('no segment or topic id');
  await env.SIGNUPS.put(NEWS_IDS, JSON.stringify(ids), { httpMetadata: { contentType: 'application/json' } });
  return ids;
}

async function newsletter(env, req) {
  if (!ORIGINS.test(req.headers.get('origin') || '')) return json(req, { error: 'forbidden' }, 403);
  const b = await readJson(req);
  if (b.company) return json(req, { ok: true });                 // bot
  const email = cleanEmail(b.email);
  if (!email) return json(req, { error: 'Address not valid.' }, 400);
  if (await tooMany(env, req)) return json(req, { error: 'Too many attempts. Try again later.' }, 429);

  const key = 'newsletter/' + (await sha('od|' + email)) + '.json';
  const isNew = !(await env.SIGNUPS.get(key));
  const rec = { email, at: new Date().toISOString(), country: (req.cf && req.cf.country) || '' };
  if (isNew) await env.SIGNUPS.put(key, JSON.stringify(rec), { httpMetadata: { contentType: 'application/json' } });
  if (!env.RESEND_KEY) { await note(env, 'RESEND_KEY not set: newsletter signup saved, no emails sent'); return json(req, { ok: true }); }

  // Runs on repeat signups too, so someone who left can come back. Each step is safe to repeat.
  try {
    const ids = await newsIds(env), who = '/contacts/' + encodeURIComponent(email);
    await resend(env, 'POST', '/contacts', { email, unsubscribed: false }, [409]);
    await resend(env, 'PATCH', who, { unsubscribed: false });
    await resend(env, 'POST', `${who}/segments/${ids.segment}`, null, [409]);
    await resend(env, 'PATCH', `${who}/topics`, { topics: [{ id: ids.topic, subscription: 'opt_in' }] });
  } catch (e) { await note(env, 'newsletter: ' + String(e.message || e).slice(0, 300)); }
  if (!isNew) return json(req, { ok: true });

  try {
    await sendMail(env, email, 'Jack Martin here',
      "You asked for my letter, so you'll get it.\n\nOnce a week I pull a week out of 1963 and tell you what happened in it. Kennedy. Oswald. New Orleans. The history is real, and I'll tell you where I found it. The opinions are mine.\n\nWrite back if you know something.\n\nJack\n\nIf you didn't sign up for this, reply and say so, and you'll be taken off the list.\nThe 1963 File comes from Oswald's Diary, a work of fiction inspired by historical events. https://oswaldsdiary.com",
      "<p>You asked for my letter, so you&rsquo;ll get it.</p><p>Once a week I pull a week out of 1963 and tell you what happened in it. Kennedy. Oswald. New Orleans. The history is real, and I&rsquo;ll tell you where I found it. The opinions are mine.</p><p>Write back if you know something.</p><p>Jack</p><p style=\"font-size:13px;color:#666\">If you didn&rsquo;t sign up for this, reply and say so, and you&rsquo;ll be taken off the list.<br>The 1963 File comes from <a href=\"https://oswaldsdiary.com\">Oswald&rsquo;s Diary</a>, a work of fiction inspired by historical events.</p>");
  } catch (e) { await note(env, 'newsletter welcome: ' + String(e.message || e).slice(0, 300)); }
  try {
    await sendMail(env, env.NOTIFY_TO || 'jack@oswaldsdiary.com', 'Newsletter signup: ' + email,
      'New signup for The 1963 File\n\nEmail: ' + email + '\nTime: ' + rec.at + '\nCountry: ' + (rec.country || 'unknown'),
      '<p>New signup for The 1963 File</p><p>Email: ' + email.replace(/[<>&"]/g, '') + '<br>Time: ' + rec.at + '<br>Country: ' + (rec.country || 'unknown') + '</p>');
  } catch (e) { await note(env, 'newsletter notice: ' + String(e.message || e).slice(0, 300)); }
  return json(req, { ok: true });
}

async function status(env, req) {
  const o = await env.SIGNUPS.get('status/last-error.json');
  return json(req, { ok: true, newsletter: (await env.SIGNUPS.get(NEWS_IDS)) ? 'ready' : 'no signups yet', resend: !!env.RESEND_KEY, bucket: !!env.SIGNUPS, lastError: o ? await o.json().catch(() => null) : null });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    try {
      if (url.pathname === '/signup' && req.method === 'POST') return await signup(env, req);
      if (url.pathname === '/newsletter' && req.method === 'POST') return await newsletter(env, req);
      if (url.pathname === '/status' && req.method === 'GET') return await status(env, req);
    } catch (e) { return json(req, { error: 'failed' }, 500); }
    return json(req, { error: 'not found' }, 404);
  },
};
