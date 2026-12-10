/* ═══ TOUPATOU - price calendar + airport comparison (Dec 2026) ═══════════════════════════════════════════════
   Jeffery: "make the price calendar prominent and allow customers to easily compare alternative airports such as
   PAP, CAP, MIA and FLL." Prices come from the Travelpayouts Data API: CACHED prices from recent searches (not live
   quotes), so the pages say "from $X" and every click runs a live search. The token stays on this server.
   PUBLIC   GET /api/toupatou/prices?origin=PAP&destination=MIA&month=2027-01&currency=usd   cheapest per day
            GET /api/toupatou/compare?origins=PAP,CAP&destinations=MIA,FLL&month=2027-01        cheapest per pair
   CONSOLE  GET/POST /api/toupatou/admin/tp   token status / set token (console code) */
const express = require('express');
const crypto = require('crypto');
const TpConfig = require('../models/TpConfig');
const { requirePin } = require('../utils/consolePin');
const router = express.Router();

const KEY = crypto.createHash('sha256').update(String(process.env.INTERNAL_SERVICE_KEY || 'toupatou-local') + '|tp-token').digest();
function enc(t) { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', KEY, iv); const e = Buffer.concat([c.update(t, 'utf8'), c.final()]); return [iv, c.getAuthTag(), e].map((b) => b.toString('base64')).join('.'); }
function dec(s) { try { const [iv, tag, e] = String(s).split('.').map((x) => Buffer.from(x, 'base64')); const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv); d.setAuthTag(tag); return Buffer.concat([d.update(e), d.final()]).toString('utf8'); } catch (e) { return ''; } }

let tokenCache = { t: null, at: 0 };
async function getToken() {
  if (process.env.TP_API_TOKEN) return process.env.TP_API_TOKEN;
  if (tokenCache.t !== null && Date.now() - tokenCache.at < 60000) return tokenCache.t;
  const c = await TpConfig.findOne({ key: 'main' }).lean();
  tokenCache = { t: c && c.tokenEnc ? dec(c.tokenEnc) : '', at: Date.now() };
  return tokenCache.t;
}

const IATA = /^[A-Z]{3}$/, MONTH = /^20\d\d-(0[1-9]|1[0-2])$/;
const CURRENCIES = ['usd', 'eur', 'cad', 'gbp', 'brl', 'dop', 'mxn'];
const cache = new Map();            /* key → { at, data } ; 6 h - these are cached prices anyway */
const TTL = 6 * 3600 * 1000;

async function tpGrouped(token, origin, destination, month, currency) {
  const k = [origin, destination, month, currency].join('|');
  const hit = cache.get(k); if (hit && Date.now() - hit.at < TTL) return hit.data;
  const u = 'https://api.travelpayouts.com/aviasales/v3/grouped_prices?' + new URLSearchParams({
    origin, destination, currency, departure_at: month, group_by: 'departure_at', token });
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 12000);
  let r; try { r = await fetch(u, { signal: ctl.signal, headers: { 'Accept-Encoding': 'gzip' } }); } finally { clearTimeout(tm); }
  if (r.status === 401) { const e = new Error('bad_token'); e.code = 'bad_token'; throw e; }
  if (!r.ok) { const e = new Error('upstream_' + r.status); e.code = 'upstream'; throw e; }
  const j = await r.json();
  const raw = (j && j.data) || {};
  const rows = (Array.isArray(raw) ? raw : Object.values(raw)).map((x) => ({
    date: String(x.departure_at || '').slice(0, 10), price: Math.round(Number(x.price) || 0), airline: x.airline || '',
    transfers: x.transfers != null ? x.transfers : null, duration: x.duration || null })).filter((x) => x.date && x.price > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  cache.set(k, { at: Date.now(), data: rows });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return rows;
}
function params(q) {
  const month = MONTH.test(String(q.month || '')) ? q.month : new Date().toISOString().slice(0, 7);
  const currency = CURRENCIES.includes(String(q.currency || '').toLowerCase()) ? String(q.currency).toLowerCase() : 'usd';
  return { month, currency };
}

router.get('/prices', async (req, res) => {
  try {
    const origin = String(req.query.origin || '').toUpperCase(), destination = String(req.query.destination || '').toUpperCase();
    if (!IATA.test(origin) || !IATA.test(destination) || origin === destination) return res.status(400).json({ error: 'bad_route' });
    const { month, currency } = params(req.query);
    const token = await getToken(); if (!token) return res.status(503).json({ error: 'not_configured' });
    const days = await tpGrouped(token, origin, destination, month, currency);
    const cheapest = days.reduce((m, d) => (!m || d.price < m.price ? d : m), null);
    res.set('Cache-Control', 'public, max-age=900');
    res.json({ origin, destination, month, currency, days, cheapest, cached: true });
  } catch (e) { res.status(e.code === 'bad_token' ? 503 : 502).json({ error: e.code || 'server' }); }
});

router.get('/compare', async (req, res) => {
  try {
    const list = (v) => [...new Set(String(v || '').toUpperCase().split(',').map((x) => x.trim()).filter((x) => IATA.test(x)))].slice(0, 4);
    const origins = list(req.query.origins), destinations = list(req.query.destinations);
    if (!origins.length || !destinations.length) return res.status(400).json({ error: 'bad_route' });
    const { month, currency } = params(req.query);
    const token = await getToken(); if (!token) return res.status(503).json({ error: 'not_configured' });
    const pairs = [];
    for (const o of origins) for (const d of destinations) if (o !== d) pairs.push([o, d]);
    const out = await Promise.all(pairs.slice(0, 12).map(async ([o, d]) => {
      try { const days = await tpGrouped(token, o, d, month, currency); const m = days.reduce((a, x) => (!a || x.price < a.price ? x : a), null);
        return { origin: o, destination: d, price: m ? m.price : null, date: m ? m.date : null, airline: m ? m.airline : '' };
      } catch (e) { if (e.code === 'bad_token') throw e; return { origin: o, destination: d, price: null, date: null }; }
    }));
    res.set('Cache-Control', 'public, max-age=900');
    res.json({ month, currency, pairs: out, cached: true });
  } catch (e) { res.status(e.code === 'bad_token' ? 503 : 502).json({ error: e.code || 'server' }); }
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
    /* prove it works before keeping it */
    const m = new Date(); m.setUTCMonth(m.getUTCMonth() + 1);
    try { await tpGrouped(token, 'PAP', 'MIA', m.toISOString().slice(0, 7), 'usd'); }
    catch (e) { if (e.code === 'bad_token') return res.status(400).json({ error: 'token_rejected' }); }
    let c = await TpConfig.findOne({ key: 'main' }); if (!c) c = new TpConfig({ key: 'main' });
    c.tokenEnc = enc(token); c.tokenTail = token.slice(-4);
    c.history.push({ by: who + ' (konsòl)', change: 'API token set (…' + token.slice(-4) + ')' }); if (c.history.length > 30) c.history = c.history.slice(-30);
    await c.save(); tokenCache = { t: null, at: 0 }; cache.clear();
    console.log('[TOUPATOU] Travelpayouts token set by ' + who);
    res.json({ ok: true, tokenTail: c.tokenTail });
  } catch (e) { console.error('[TOUPATOU]', e.message); res.status(500).json({ error: 'server' }); }
});

module.exports = router;
