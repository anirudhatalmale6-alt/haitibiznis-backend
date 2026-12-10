/* TouPaTou - Travelpayouts Data API access, shared by routes/toupatou.js (calendar, compare, AI) and
   utils/priceAlertSweep.js. CACHED prices from recent searches, never live quotes - callers say "from". */
const crypto = require('crypto');
const TpConfig = require('../models/TpConfig');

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
const cache = new Map();
const TTL = 6 * 3600 * 1000;

async function tpGrouped(token, origin, destination, month, currency, opts) {
  const k = [origin, destination, month, currency].join('|');
  const hit = cache.get(k); if (hit && !(opts && opts.fresh) && Date.now() - hit.at < TTL) return hit.data;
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
function cheapest(rows) { return (rows || []).reduce((m, d) => (!m || d.price < m.price ? d : m), null); }
function resetToken() { tokenCache = { t: null, at: 0 }; cache.clear(); }
/* nearby airports a traveller would accept instead (Jeffery: "PAP, CAP, MIA and FLL") */
const NEAR = { PAP: ['PAP', 'CAP'], CAP: ['PAP', 'CAP'], MIA: ['MIA', 'FLL'], FLL: ['MIA', 'FLL'], NYC: ['JFK', 'EWR'], JFK: ['JFK', 'EWR'], EWR: ['JFK', 'EWR'],
  PAR: ['CDG', 'ORY'], CDG: ['CDG', 'ORY'], ORY: ['CDG', 'ORY'], SDQ: ['SDQ', 'PUJ'], PUJ: ['SDQ', 'PUJ'], ORL: ['MCO', 'FLL'], MCO: ['MCO', 'FLL'] };

module.exports = { enc, dec, getToken, tpGrouped, cheapest, resetToken, IATA, MONTH, CURRENCIES, NEAR };
