/* ═══ TOUPATOU API (Dec 2026) ══════════════════════════════════════════════════════════════════════════════
   Jeffery: "make the price calendar prominent and allow customers to easily compare alternative airports such as
   PAP, CAP, MIA and FLL" (free) + "TouPaTou AI and email and WhatsApp price-drop alerts" ($10 milestone).
   Prices = Travelpayouts Data API (utils/tpData.js): CACHED prices from recent searches, so every figure is "from"
   and the search itself shows the live price. The AI never writes a price - prices are attached from the data.
   PUBLIC   GET  /prices  /compare                  calendar + nearby airports
            POST /ai                                TouPaTou AI (one question → intent + real price options)
            POST /alerts   GET /alerts/:id          create / read an alert (the id+token is the only key)
            POST /alerts/:id/stop                   one-tap stop
   CONSOLE  GET/POST /admin/tp   GET/POST /admin/impact   GET /admin/impact/audit (read-only)   GET /admin/alerts   GET/POST /admin/wa-template */
const express = require('express');
const crypto = require('crypto');
const TpConfig = require('../models/TpConfig');
const PriceAlert = require('../models/PriceAlert');
const { requirePin } = require('../utils/consolePin');
const ImpactConfig = require('../models/ImpactConfig');
const impact = require('../utils/impact');
const tp = require('../utils/tpData');
const router = express.Router();

function params(q) {
  const month = tp.MONTH.test(String(q.month || '')) ? q.month : new Date().toISOString().slice(0, 7);
  const currency = tp.CURRENCIES.includes(String(q.currency || '').toLowerCase()) ? String(q.currency).toLowerCase() : 'usd';
  return { month, currency };
}
function nowMonth() { return new Date().toISOString().slice(0, 7); }
function monthAdd(m, n) { const d = new Date(m + '-15T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); }

/* tiny per-IP limiter (AI calls cost money; alerts must not be sprayed) */
const hits = new Map();
function limited(req, bucket, max, windowMs) {
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const k = bucket + '|' + ip, now = Date.now(), arr = (hits.get(k) || []).filter((t) => now - t < windowMs);
  arr.push(now); hits.set(k, arr); if (hits.size > 5000) hits.delete(hits.keys().next().value);
  return arr.length > max;
}

router.get('/prices', async (req, res) => {
  try {
    const origin = String(req.query.origin || '').toUpperCase(), destination = String(req.query.destination || '').toUpperCase();
    if (!tp.IATA.test(origin) || !tp.IATA.test(destination) || origin === destination) return res.status(400).json({ error: 'bad_route' });
    const { month, currency } = params(req.query);
    const token = await tp.getToken(); if (!token) return res.status(503).json({ error: 'not_configured' });
    const days = await tp.tpGrouped(token, origin, destination, month, currency);
    res.set('Cache-Control', 'public, max-age=900');
    res.json({ origin, destination, month, currency, days, cheapest: tp.cheapest(days), cached: true });
  } catch (e) { res.status(e.code === 'bad_token' ? 503 : 502).json({ error: e.code || 'server' }); }
});

async function comparePairs(token, origins, destinations, month, currency) {
  const pairs = [];
  for (const o of origins) for (const d of destinations) if (o !== d) pairs.push([o, d]);
  return Promise.all(pairs.slice(0, 12).map(async ([o, d]) => {
    try { const m = tp.cheapest(await tp.tpGrouped(token, o, d, month, currency));
      return { origin: o, destination: d, price: m ? m.price : null, date: m ? m.date : null, airline: m ? m.airline : '' };
    } catch (e) { if (e.code === 'bad_token') throw e; return { origin: o, destination: d, price: null, date: null }; }
  }));
}
router.get('/compare', async (req, res) => {
  try {
    const list = (v) => [...new Set(String(v || '').toUpperCase().split(',').map((x) => x.trim()).filter((x) => tp.IATA.test(x)))].slice(0, 4);
    const origins = list(req.query.origins), destinations = list(req.query.destinations);
    if (!origins.length || !destinations.length) return res.status(400).json({ error: 'bad_route' });
    const { month, currency } = params(req.query);
    const token = await tp.getToken(); if (!token) return res.status(503).json({ error: 'not_configured' });
    const out = await comparePairs(token, origins, destinations, month, currency);
    res.set('Cache-Control', 'public, max-age=900');
    res.json({ month, currency, pairs: out, cached: true });
  } catch (e) { res.status(e.code === 'bad_token' ? 503 : 502).json({ error: e.code || 'server' }); }
});

/* ═══ TOUPATOU AI ═══════════════════════════════════════════════════════════════════════════════════════════
   One model call turns the traveller's sentence into a structured intent + a short friendly reply WITHOUT
   prices; this server then attaches real prices (cheapest days within budget, nearby airports). So the AI can
   never invent a fare. Model: claude-opus-5-5 at low effort by default (TOUPATOU_AI_MODEL to change). */
const AI_MODEL = () => process.env.TOUPATOU_AI_MODEL || 'claude-opus-5-5';
const AI_SYSTEM = [
  'You are TouPaTou AI, the travel assistant of TouPaTou by HaitiBiznis (flights, hotels, car rentals, experiences).',
  'Many users are Haitian or travel to/from Haiti. Users write in Haitian Creole, French, English, Spanish or Portuguese.',
  'Read the traveller\'s message and fill the JSON fields:',
  '- language: the language they wrote in (ht, fr, en, es or pt).',
  '- origin_iata / destination_iata: 3-letter IATA airport or city codes (e.g. PAP Port-au-Prince, CAP Cap-Haitien, MIA Miami, FLL Fort Lauderdale, NYC New York, BOS Boston, YUL/YMQ Montreal, PAR Paris, SDQ Santo Domingo, PUJ Punta Cana). Empty string when not stated or not inferable. Haitian names: Potoprens=PAP, Okap=CAP, Jakmel=JAK, Okay=CYA.',
  '- destination_name: the place name as a traveller would write it, for hotel/activity searches.',
  '- month: YYYY-MM of the trip. Use the current date given to resolve "next month", "in January", "for Christmas". Empty if unknown.',
  '- depart_date: YYYY-MM-DD if the traveller gives a day or a relative day ("December 12", "next Friday", "next week" = the Monday of next week). Empty if only a month or nothing.',
  '- flex_days: how many days before/after depart_date they accept (0 = exact day). "around", "flexible", "next week", "cheaper" usually mean 3-7. Default 0 when an exact day is given, 3 otherwise.',
  '- return_date: YYYY-MM-DD if they give a return day, else empty.',
  '- prefer: "cheapest" if they ask for cheaper/the lowest price, "direct" if they want non-stop, else "".',
  '- luxury: if they ask for a LUXURY service, its category: "jets" (private jet, charter, empty leg, jet card), "heli" (helicopter), "cars" (exotic/luxury car, supercar, chauffeur, limousine), "villas" (luxury villa, private home, mansion rental), "yachts" (yacht, superyacht, boat charter), "estate" (buy luxury property, real estate), "vip" (VIP experience, VIP tickets, private tour, bottle service), "concierge" (anything else premium or a personal assistant request). Empty for ordinary travel (airline flights, normal hotels, rental cars). For a luxury request your reply must NOT promise prices: say you will show the best providers to request a quote.',
  'CONVERSATION: this may be a follow-up ("What about Fort Lauderdale?", "Find me something cheaper next week", "and for 3 people?"). Start from the previous search given below and change ONLY what the new message changes; keep everything else.',
  '- budget_usd: the budget per person in US dollars if given (convert roughly from HTG at 130 HTG = 1 USD, from EUR at 1.08), else 0.',
  '- travelers: number of people (default 1). trip_days: length of stay in days if given, else 0.',
  '- wants: which of flights, hotels, cars, experiences, transfers they need (at least flights if they talk about going somewhere). Tours, excursions, activities, things to do, sightseeing = experiences. Airport transfer, airport pickup, taxi or shuttle from/to the airport, private driver to the hotel = transfers.',
  '- activity: 1-5 ENGLISH search words for the tour/activity/experience they want, e.g. "Citadelle tour", "snorkeling", "food tour", "waterfall hike", "helicopter tour", "private helicopter charter", "VIP nightlife". For helicopters: "helicopter tour" if it is sightseeing, "private helicopter charter" if it is a private flight/transfer from A to B. Empty if none.',
  '- reply: 1-3 short friendly sentences in THEIR language saying what you will look for. NEVER state or guess any price, airline, schedule or availability - real prices are added below your reply by the system.',
  '- clarify: if the origin, destination or month is missing, one short question in their language asking for it; else empty string.',
  'If the message is not about travel, set reply to a short polite note (in their language) that you help with trips, and leave the other fields empty.'
].join('\n');
const AI_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['language', 'origin_iata', 'destination_iata', 'destination_name', 'month', 'depart_date', 'flex_days', 'return_date', 'prefer', 'luxury', 'activity', 'budget_usd', 'travelers', 'trip_days', 'wants', 'reply', 'clarify'],
  properties: {
    language: { type: 'string', enum: ['ht', 'fr', 'en', 'es', 'pt'] },
    origin_iata: { type: 'string' }, destination_iata: { type: 'string' }, destination_name: { type: 'string' },
    month: { type: 'string' }, depart_date: { type: 'string' }, flex_days: { type: 'integer' }, return_date: { type: 'string' }, prefer: { type: 'string', enum: ['cheapest', 'direct', ''] },
    luxury: { type: 'string', enum: ['', 'jets', 'heli', 'cars', 'villas', 'yachts', 'estate', 'vip', 'concierge'] },
    activity: { type: 'string' },
    budget_usd: { type: 'number' }, travelers: { type: 'integer' }, trip_days: { type: 'integer' },
    wants: { type: 'array', items: { type: 'string', enum: ['flights', 'hotels', 'cars', 'experiences', 'transfers'] } },
    reply: { type: 'string' }, clarify: { type: 'string' }
  }
};
let anthropicClient = null;
function aiClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!anthropicClient) { const Anthropic = require('@anthropic-ai/sdk').default; anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }); }
  return anthropicClient;
}
async function askModel(message, prev, lang, history, luxMode) {
  const client = aiClient(); if (!client) { const e = new Error('ai_not_configured'); e.code = 'ai_not_configured'; throw e; }
  const ctx = 'Current date: ' + new Date().toISOString().slice(0, 10) + ' (' + new Date().toLocaleDateString('en-US', { weekday: 'long', timeZone: 'America/New_York' }) + '). Page language: ' + lang + '.' +
    (luxMode ? '\nThe traveller is browsing TouPaTou Luxury: when the request is ambiguous (e.g. "Miami Friday, 6 of us"), treat it as a luxury request and pick the closest luxury category.' : '') +
    (history && history.length ? '\nEarlier messages from this traveller, oldest first: ' + JSON.stringify(history) : '') +
    (prev ? '\nPrevious search in this conversation (keep what the new message does not change): ' + JSON.stringify(prev) : '');
  const req = { model: AI_MODEL(), max_tokens: 2000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: AI_SCHEMA } },
    system: AI_SYSTEM, messages: [{ role: 'user', content: ctx + '\n\nTraveller: ' + message }] };
  let response;
  try { response = await client.beta.messages.create(Object.assign({ betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, req)); }
  catch (e) {
    /* a model/key that does not accept the refusal-fallback option must not take the assistant down */
    if (e && e.status === 400 && /fallback/i.test(String(e.message))) response = await client.messages.create(req); else throw e;
  }
  if (response.stop_reason === 'refusal') { const e = new Error('refused'); e.code = 'refused'; throw e; }
  const txt = (response.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  return JSON.parse(txt);
}
router.post('/ai', async (req, res) => {
  try {
    const b = req.body || {};
    const message = String(b.message || '').trim().slice(0, 600);
    const lang = ['ht', 'fr', 'en', 'es', 'pt'].includes(b.lang) ? b.lang : 'en';
    if (message.length < 2) return res.status(400).json({ error: 'empty' });
    if (limited(req, 'ai', 20, 3600 * 1000)) return res.status(429).json({ error: 'slow_down' });
    const P = b.prev && typeof b.prev === 'object' ? b.prev : null;
    const prev = P ? { origin_iata: String(P.origin_iata || '').slice(0, 3), destination_iata: String(P.destination_iata || '').slice(0, 3), destination_name: String(P.destination_name || '').slice(0, 60),
      month: String(P.month || '').slice(0, 7), depart_date: String(P.depart_date || '').slice(0, 10), flex_days: Number(P.flex_days) || 0, return_date: String(P.return_date || '').slice(0, 10),
      budget_usd: Number(P.budget_usd) || 0, travelers: Number(P.travelers) || 1, trip_days: Number(P.trip_days) || 0, prefer: String(P.prefer || '').slice(0, 10),
      luxury: String(P.luxury || '').slice(0, 10) } : null;
    const history = Array.isArray(b.history) ? b.history.slice(-4).map((x) => String(x || '').slice(0, 300)) : [];
    const intent = await askModel(message, prev, lang, history, b.mode === 'lux');
    const o = String(intent.origin_iata || '').toUpperCase(), d = String(intent.destination_iata || '').toUpperCase();
    intent.origin_iata = tp.IATA.test(o) ? o : ''; intent.destination_iata = tp.IATA.test(d) ? d : '';
    if (!tp.MONTH.test(intent.month || '') || intent.month < nowMonth()) intent.month = '';
    const DAY = /^20\d\d-\d\d-\d\d$/, todayS = new Date().toISOString().slice(0, 10);
    if (!DAY.test(intent.depart_date || '') || intent.depart_date < todayS) intent.depart_date = '';
    if (!DAY.test(intent.return_date || '') || intent.return_date < todayS || (intent.depart_date && intent.return_date <= intent.depart_date)) intent.return_date = '';
    intent.flex_days = Math.max(0, Math.min(14, Number(intent.flex_days) || 0));
    if (intent.depart_date && !intent.month) intent.month = intent.depart_date.slice(0, 7);
    if (!['jets', 'heli', 'cars', 'villas', 'yachts', 'estate', 'vip', 'concierge'].includes(intent.luxury)) intent.luxury = '';
    intent.activity = String(intent.activity || '').replace(/[^\p{L}\p{N} '&-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    const out = { intent, reply: intent.reply || '', clarify: intent.clarify || '', options: [], compare: [], prices: 'none' };
    /* TouPaTou Luxury (11 Dec): a luxury request gets provider links on the page, never airline fares */
    const token = intent.luxury ? null : await tp.getToken();
    if (token && intent.origin_iata && intent.destination_iata && intent.origin_iata !== intent.destination_iata) {
      /* the date window: an exact day ± flex_days, else the month, else this month + next */
      let from = '', to = '';
      if (intent.depart_date) { const f = intent.flex_days; const d0 = new Date(intent.depart_date + 'T12:00:00Z');
        from = new Date(d0.getTime() - f * 864e5).toISOString().slice(0, 10); to = new Date(d0.getTime() + f * 864e5).toISOString().slice(0, 10); }
      const months = from ? [...new Set([from.slice(0, 7), to.slice(0, 7)])] : (intent.month ? [intent.month] : [nowMonth(), monthAdd(nowMonth(), 1)]);
      let days = [];
      for (const m of months) { try { days = days.concat(await tp.tpGrouped(token, intent.origin_iata, intent.destination_iata, m, 'usd')); } catch (e) { if (e.code === 'bad_token') break; } }
      const today = new Date().toISOString().slice(0, 10);
      days = days.filter((x) => x.date >= today && (!from || (x.date >= (from < today ? today : from) && x.date <= to)));
      if (intent.prefer === 'direct' && days.some((x) => x.transfers === 0)) days = days.filter((x) => x.transfers === 0);
      days.sort((a, b2) => a.price - b2.price);
      out.window = from ? { from: from < today ? today : from, to } : null;
      const budget = Number(intent.budget_usd) || 0;
      const within = budget ? days.filter((x) => x.price <= budget) : days;
      out.options = (within.length ? within : days).slice(0, 3).map((x) => ({ origin: intent.origin_iata, destination: intent.destination_iata, date: x.date, price: x.price, airline: x.airline, transfers: x.transfers }));
      out.prices = days.length ? (budget && !within.length ? 'over_budget' : 'ok') : 'none';
      const go = tp.NEAR[intent.origin_iata] || [intent.origin_iata], gd = tp.NEAR[intent.destination_iata] || [intent.destination_iata];
      if (go.length > 1 || gd.length > 1) {
        try { out.compare = (await comparePairs(token, go, gd, months[0], 'usd')).filter((p) => p.price).sort((a, b2) => a.price - b2.price).slice(0, 4); } catch (e) { /* calendar still works */ }
      }
      if (!days.length && !out.prices) out.prices = 'none';
    } else if (intent.luxury) out.prices = 'luxury';
    else if (!token) out.prices = 'not_configured';
    res.json(out);
  } catch (e) {
    console.error('[TOUPATOU AI]', e.code || '', e.message);
    res.status(e.code === 'ai_not_configured' ? 503 : (e.code === 'refused' ? 422 : 502)).json({ error: e.code || 'ai_failed' });
  }
});

/* ═══ PRICE-DROP ALERTS ═════════════════════════════════════════════════════════════════════════════════════ */
const looksLikeEmail = (s) => /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(String(s || '').trim());
function cleanPhone(p) { const d = String(p || '').replace(/[^\d+]/g, ''); const n = d.replace(/\D/g, ''); return n.length >= 8 && n.length <= 15 ? (d.startsWith('+') ? d : (n.length === 8 ? '+509' + n : '+' + n)) : ''; }
function alertView(a) { return { id: String(a._id), origin: a.origin, destination: a.destination, month: a.month, currency: a.currency, baseline: a.baseline, lastPrice: a.lastPrice,
  active: a.active, email: a.email ? a.email.replace(/^(.).*(@.*)$/, '$1…$2') : '', phone: a.phone ? '…' + a.phone.slice(-4) : '', notifyCount: a.notifyCount, lang: a.lang }; }
async function findByKey(id, t) {
  if (!/^[a-f0-9]{24}$/.test(String(id)) || !t) return null;
  const a = await PriceAlert.findById(id); if (!a) return null;
  const ok = a.stopToken.length === String(t).length && crypto.timingSafeEqual(Buffer.from(a.stopToken), Buffer.from(String(t)));
  return ok ? a : null;
}
router.post('/alerts', async (req, res) => {
  try {
    const b = req.body || {};
    if (limited(req, 'alert', 10, 3600 * 1000)) return res.status(429).json({ error: 'slow_down' });
    const origin = String(b.origin || '').toUpperCase(), destination = String(b.destination || '').toUpperCase();
    if (!tp.IATA.test(origin) || !tp.IATA.test(destination) || origin === destination) return res.status(400).json({ error: 'bad_route' });
    const month = tp.MONTH.test(String(b.month || '')) ? b.month : nowMonth();
    if (month < nowMonth()) return res.status(400).json({ error: 'past_month' });
    const email = looksLikeEmail(b.email) ? String(b.email).trim().toLowerCase().slice(0, 120) : '';
    const phone = cleanPhone(b.phone);
    if (!email && !phone) return res.status(400).json({ error: 'contact_required' });
    if (b.consent !== true) return res.status(400).json({ error: 'consent_required' });
    const lang = ['ht', 'fr', 'en', 'es', 'pt'].includes(b.lang) ? b.lang : 'en';
    const who = [email && { email }, phone && { phone }].filter(Boolean);
    if (await PriceAlert.countDocuments({ active: true, $or: who }) >= 5) return res.status(400).json({ error: 'too_many_alerts' });
    const dup = await PriceAlert.findOne({ active: true, origin, destination, month, $or: who });
    if (dup) return res.json({ ok: true, existing: true, alert: alertView(dup), key: String(dup._id) + '.' + dup.stopToken });
    let base = 0;
    const token = await tp.getToken();
    if (token) { try { const m = tp.cheapest(await tp.tpGrouped(token, origin, destination, month, 'usd')); base = m ? m.price : 0; } catch (e) {} }
    const a = await PriceAlert.create({ origin, destination, month, email, phone, lang, baseline: base, lastPrice: base, stopToken: crypto.randomBytes(16).toString('hex') });
    try { await require('../utils/priceAlertSweep').sendConfirmation(a); } catch (e) { console.error('[ALERT confirm]', e.message); }
    console.log('[ALERT] new ' + origin + '-' + destination + ' ' + month);
    res.json({ ok: true, alert: alertView(a), key: String(a._id) + '.' + a.stopToken });
  } catch (e) { console.error('[ALERT]', e.message); res.status(500).json({ error: 'server' }); }
});
router.get('/alerts/:id', async (req, res) => {
  const a = await findByKey(req.params.id, req.query.t).catch(() => null);
  if (!a) return res.status(404).json({ error: 'not_found' });
  res.set('Cache-Control', 'no-store'); res.json({ alert: alertView(a) });
});
router.post('/alerts/:id/stop', async (req, res) => {
  const a = await findByKey(req.params.id, (req.body && req.body.t) || req.query.t).catch(() => null);
  if (!a) return res.status(404).json({ error: 'not_found' });
  if (a.active) { a.active = false; a.lastResult = 'stopped by traveller'; await a.save(); }
  res.json({ ok: true, alert: alertView(a) });
});

/* ═══ VOICE (10 Dec 2026, inside the TouPaTou AI milestone) ════════════════════════════════════════════════════
   Jeffery: "Add a microphone button for AI voice search and optional spoken responses ... especially Haitian Creole."
   Phones' built-in voice typing has no Kreyòl, so the audio comes here and goes to OpenAI on Jeffery's own key
   (OPENAI_API_KEY, the flyer AI's key). Tested 10 Dec: gpt-4o-transcribe returned a spoken Kreyòl request word for
   word (whisper-1 turned it into French). Spoken answers use the voice already approved for the Tikè Lakay tutorials.
   Nothing is stored: the audio is passed through and dropped. */
const multer = require('multer');
const audioUp = multer({ storage: multer.memoryStorage(), limits: { fileSize: 3 * 1024 * 1024, files: 1 },
  fileFilter: (req, f, cb) => cb(null, /^audio\/|^video\/webm|^application\/octet-stream/.test(f.mimetype || '')) });
const STT_HINT = { ht: 'Yon moun k ap pale Kreyòl ayisyen pou chèche yon vòl, otèl oswa machin. Pòtoprens, Okap, Jakmèl, Mayami.',
  fr: 'Une personne cherche un vol, un hôtel ou une voiture. Port-au-Prince, Cap-Haïtien, Miami.', en: 'A traveller asks for flights, hotels or car rentals. Port-au-Prince, Cap-Haitien, Miami.',
  es: 'Una persona busca un vuelo, hotel o auto. Puerto Príncipe, Cabo Haitiano, Miami.', pt: 'Uma pessoa procura voo, hotel ou carro. Porto Príncipe, Cabo Haitiano, Miami.' };
const VOICE_INS = {
  ht: 'You are a native Haitian Creole speaker from Port-au-Prince. Speak Haitian Creole (Kreyòl ayisyen) fluidly and naturally, warm and friendly, like a Haitian radio host explaining something to a friend. Link the words smoothly into full sentences, no robotic pauses between words, no French accent. Relaxed, medium-slow pace.',
  en: 'Warm, clear, friendly travel assistant. Medium pace.',
  fr: 'Voix chaleureuse et claire d’assistante de voyage, en français standard. Phrases fluides et naturelles, rythme moyen.',
  es: 'Voz cálida y clara de asistente de viajes, en español latinoamericano neutro. Frases fluidas y naturales, ritmo medio.',
  pt: 'Voz calorosa e clara de assistente de viagens, em português do Brasil. Frases fluidas e naturais, ritmo médio.' };
const ttsCache = new Map();
router.post('/voice/transcribe', (req, res) => {
  audioUp.single('audio')(req, res, async (err) => {
    try {
      if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'too_long' : 'bad_audio' });
      if (!req.file || req.file.size < 800) return res.status(400).json({ error: 'no_audio' });
      if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'voice_not_configured' });
      if (limited(req, 'stt', 40, 3600 * 1000)) return res.status(429).json({ error: 'slow_down' });
      const lang = ['ht', 'fr', 'en', 'es', 'pt'].includes(req.body.lang) ? req.body.lang : 'en';
      const type = (req.file.mimetype || 'audio/webm').split(';')[0];
      const ext = /mp4|m4a|aac/.test(type) ? 'm4a' : (/ogg/.test(type) ? 'ogg' : (/mpeg|mp3/.test(type) ? 'mp3' : (/wav/.test(type) ? 'wav' : 'webm')));
      const fd = new FormData();
      fd.append('model', process.env.TOUPATOU_STT_MODEL || 'gpt-4o-transcribe');
      fd.append('prompt', STT_HINT[lang]);
      if (lang !== 'ht') fd.append('language', lang);
      fd.append('file', new Blob([req.file.buffer], { type }), 'voice.' + ext);
      const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY }, body: fd });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { console.error('[VOICE stt]', r.status, JSON.stringify(j).slice(0, 200)); return res.status(502).json({ error: 'stt_failed' }); }
      res.json({ text: String(j.text || '').trim().slice(0, 600) });
    } catch (e) { console.error('[VOICE stt]', e.message); res.status(500).json({ error: 'server' }); }
  });
});
router.post('/voice/speak', async (req, res) => {
  try {
    const text = String((req.body && req.body.text) || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    const lang = ['ht', 'fr', 'en', 'es', 'pt'].includes(req.body && req.body.lang) ? req.body.lang : 'en';
    if (!text) return res.status(400).json({ error: 'empty' });
    if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'voice_not_configured' });
    const k = crypto.createHash('sha1').update(lang + '|' + text).digest('hex');
    let buf = ttsCache.get(k);
    if (!buf) {
      if (limited(req, 'tts', 40, 3600 * 1000)) return res.status(429).json({ error: 'slow_down' });
      const r = await fetch('https://api.openai.com/v1/audio/speech', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: process.env.TOUPATOU_TTS_MODEL || 'gpt-4o-mini-tts', voice: 'coral', input: text, instructions: VOICE_INS[lang], response_format: 'mp3' }) });
      if (!r.ok) { console.error('[VOICE tts]', r.status, (await r.text().catch(() => '')).slice(0, 200)); return res.status(502).json({ error: 'tts_failed' }); }
      buf = Buffer.from(await r.arrayBuffer());
      ttsCache.set(k, buf); if (ttsCache.size > 150) ttsCache.delete(ttsCache.keys().next().value);
    }
    res.set('Content-Type', 'audio/mpeg'); res.set('Cache-Control', 'public, max-age=86400'); res.send(buf);
  } catch (e) { console.error('[VOICE tts]', e.message); res.status(500).json({ error: 'server' }); }
});

/* ── CONSOLE ── */
router.use('/admin', requirePin);
router.get('/admin/tp', async (req, res) => {
  const c = await TpConfig.findOne({ key: 'main' }).lean();
  res.set('Cache-Control', 'no-store');
  res.json({ tokenSet: !!(c && c.tokenEnc) || !!process.env.TP_API_TOKEN, tokenTail: (c && c.tokenTail) || '', marker: (c && c.marker) || '819670', trs: (c && c.trs) || '614520',
    history: ((c && c.history) || []).slice(-5).reverse() });
});
router.post('/admin/tp', async (req, res) => {
  try {
    const who = String((req.body && req.body.by) || '').trim().slice(0, 60);
    const token = String((req.body && req.body.token) || '').trim();
    if (!who) return res.status(400).json({ error: 'name_required' });
    if (!/^[A-Za-z0-9]{16,64}$/.test(token)) return res.status(400).json({ error: 'bad_format' });
    try { await tp.tpGrouped(token, 'PAP', 'MIA', monthAdd(nowMonth(), 1), 'usd', { fresh: true }); }      /* prove it works before keeping it */
    catch (e) { if (e.code === 'bad_token') return res.status(400).json({ error: 'token_rejected' }); }
    let c = await TpConfig.findOne({ key: 'main' }); if (!c) c = new TpConfig({ key: 'main' });
    c.tokenEnc = tp.enc(token); c.tokenTail = token.slice(-4);
    c.history.push({ by: who + ' (konsòl)', change: 'API token set (…' + token.slice(-4) + ')' }); if (c.history.length > 30) c.history = c.history.slice(-30);
    await c.save(); tp.resetToken();
    console.log('[TOUPATOU] Travelpayouts token set by ' + who);
    res.json({ ok: true, tokenTail: c.tokenTail });
  } catch (e) { console.error('[TOUPATOU]', e.message); res.status(500).json({ error: 'server' }); }
});
/* Impact.com partner API credentials (Account SID + Auth Token) - same rules as the Travelpayouts token */
router.get('/admin/impact', async (req, res) => {
  const c = await ImpactConfig.findOne({ key: 'main' }).lean();
  res.set('Cache-Control', 'no-store');
  res.json({ set: !!(c && c.sidEnc && c.tokenEnc) || !!(process.env.IMPACT_SID && process.env.IMPACT_TOKEN), sidHint: (c && c.sidHint) || '', tokenTail: (c && c.tokenTail) || '',
    history: ((c && c.history) || []).slice(-5).reverse() });
});
router.post('/admin/impact', async (req, res) => {
  try {
    const b = req.body || {}, who = String(b.by || '').trim().slice(0, 60), sid = String(b.sid || '').trim(), token = String(b.token || '').trim();
    if (!who) return res.status(400).json({ error: 'name_required' });
    if (!/^[A-Za-z0-9]{16,64}$/.test(sid)) return res.status(400).json({ error: 'impact_bad_sid' });
    if (!/^[A-Za-z0-9._~\-]{16,80}$/.test(token)) return res.status(400).json({ error: 'impact_bad_token' });
    try { await impact.impactGet({ sid, token }, 'Campaigns', { PageSize: 1 }); }          /* prove it works before keeping it */
    catch (e) { if (e.status === 401 || e.status === 403) return res.status(400).json({ error: 'impact_rejected' }); throw e; }
    let c = await ImpactConfig.findOne({ key: 'main' }); if (!c) c = new ImpactConfig({ key: 'main' });
    c.sidEnc = tp.enc(sid); c.sidHint = sid.slice(0, 4) + '…' + sid.slice(-4); c.tokenEnc = tp.enc(token); c.tokenTail = token.slice(-4);
    c.history.push({ by: who + ' (konsòl)', change: 'Impact API set (SID ' + c.sidHint + ', token …' + c.tokenTail + ')' }); if (c.history.length > 30) c.history = c.history.slice(-30);
    await c.save(); impact.resetCreds();
    console.log('[TOUPATOU] Impact credentials set by ' + who);
    res.json({ ok: true, sidHint: c.sidHint, tokenTail: c.tokenTail });
  } catch (e) { console.error('[TOUPATOU impact]', e.message); res.status(502).json({ error: 'impact_unreachable' }); }
});
router.get('/admin/impact/audit', async (req, res) => {
  const creds = await impact.getCreds(); res.set('Cache-Control', 'no-store');
  if (!creds) return res.status(400).json({ error: 'impact_not_set' });
  try { res.json(await impact.audit(creds)); } catch (e) { res.status(502).json({ error: 'impact_unreachable' }); }
});
router.get('/admin/alerts', async (req, res) => {
  const [active, total, sent] = await Promise.all([PriceAlert.countDocuments({ active: true }), PriceAlert.countDocuments({}),
    PriceAlert.aggregate([{ $group: { _id: null, n: { $sum: '$notifyCount' } } }])]);
  const wa = await require('../utils/priceAlertSweep').waTemplateStatus().catch((e) => ({ error: e.message }));
  res.set('Cache-Control', 'no-store');
  res.json({ active, total, alertsSent: (sent[0] && sent[0].n) || 0, whatsapp: wa });
});
router.post('/admin/wa-template', async (req, res) => {
  try { res.json(await require('../utils/priceAlertSweep').createWaTemplates()); }
  catch (e) { res.status(502).json({ error: e.message.slice(0, 300) }); }
});

module.exports = router;
