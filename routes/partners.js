/* ═══ TIKÈ LAKAY PARTNERS (affiliate links) - Dec 2026 ═══════════════════════════════════════════════════════
   PUBLIC   GET  /api/partners?country=US     the ACTIVE partners the pages show (homepage tiles, event + ticket pages)
            POST /api/partners/click          the page's beacon beside a click (the affiliate link is never wrapped)
   CONSOLE  /api/partners/admin/*             Jennifer (console code): list + clicks, add/update, on/off - every change logged */
const express = require('express');
const mongoose = require('mongoose');
const Partner = require('../models/Partner');
const PartnerClick = require('../models/PartnerClick');
const { requirePin } = require('../utils/consolePin');
const router = express.Router();

let seeded = false;
async function ensureSeed() { if (seeded) return; seeded = true; try { await Partner.seedIfEmpty(); await Partner.ensureLuxury(); } catch (e) { seeded = false; } }

router.get('/', async (req, res) => {
  try {
    await ensureSeed();
    const country = String(req.query.country || '').trim().toUpperCase();
    const site = Partner.SITES.includes(req.query.site) ? req.query.site : '';
    const rows = await Partner.find({ active: true, url: { $ne: '' } }).sort({ sort: 1, name: 1 });
    const list = rows.filter((p) => !p.countries || !p.countries.length || !country || p.countries.includes(country))
      .filter((p) => !site || !p.sites || !p.sites.length || p.sites.includes(site)).map((p) => p.publicView());
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ partners: list });
  } catch (e) { res.status(500).json({ error: 'server' }); }
});

router.post('/click', express.text({ type: '*/*', limit: '2kb' }), async (req, res) => {
  try {
    let b = req.body; if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
    b = b || {};
    const key = String(b.partner || '').toLowerCase();
    if (!/^[a-z0-9-]{2,30}$/.test(key) || !(await Partner.exists({ key, active: true }))) return res.status(204).end();
    const ev = mongoose.Types.ObjectId.isValid(String(b.eventId || '')) ? b.eventId : undefined;
    await PartnerClick.create({ partner: key, event: ev, context: ['event', 'ticket', 'home', 'toupatou'].includes(b.context) ? b.context : '',
      category: Partner.CATEGORIES.includes(b.category) ? b.category : '' });
    res.status(204).end();
  } catch (e) { res.status(204).end(); }
});

/* ── CONSOLE ── */
router.use('/admin', requirePin);
const by = (req) => String((req.body && req.body.by) || '').trim().slice(0, 60);
function cleanUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  try { const x = new URL(s); return (x.protocol === 'https:' || x.protocol === 'http:') ? s.slice(0, 600) : null; } catch (e) { return null; }
}
async function clicksByPartner(days) {
  const since = new Date(Date.now() - days * 86400000);
  const rows = await PartnerClick.aggregate([{ $match: { at: { $gte: since } } }, { $group: { _id: '$partner', n: { $sum: 1 } } }]);
  const out = {}; rows.forEach((r) => { out[r._id] = r.n; }); return out;
}
function adminView(p, clicks) {
  return { key: p.key, name: p.name, icon: p.icon, logo: p.logo || '', categories: p.categories, url: p.url, cities: Object.fromEntries(p.cities || []),
    countries: p.countries || [], sites: p.sites || [], templates: Object.fromEntries(p.templates || []), active: p.active, sort: p.sort, clicks30: clicks[p.key] || 0,
    updatedAt: p.updatedAt, history: (p.history || []).slice(-10).reverse() };
}

router.get('/admin', async (req, res) => {
  try {
    await ensureSeed();
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const [rows, clicks] = await Promise.all([Partner.find().sort({ sort: 1, name: 1 }), clicksByPartner(days)]);
    res.set('Cache-Control', 'no-store');
    res.json({ partners: rows.map((p) => adminView(p, clicks)), categories: Partner.CATEGORIES, sites: Partner.SITES, days });
  } catch (e) { res.status(500).json({ error: 'server' }); }
});

/* add a partner, or update one (by key): name, icon, categories, link, city links, countries, on/off */
router.post('/admin', async (req, res) => {
  try {
    const who = by(req); const b = req.body || {};
    if (!who) return res.status(400).json({ error: 'name_required' });
    const key = String(b.key || b.name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
    if (key.length < 2) return res.status(400).json({ error: 'key_required' });
    let p = await Partner.findOne({ key });
    const isNew = !p;
    if (isNew) {
      if (!String(b.name || '').trim()) return res.status(400).json({ error: 'partner_name_required' });
      p = new Partner({ key, name: String(b.name).trim().slice(0, 60), history: [] });
    }
    const changes = [];
    if (b.name !== undefined && String(b.name).trim() && String(b.name).trim() !== p.name) { changes.push('name: ' + p.name + ' → ' + String(b.name).trim()); p.name = String(b.name).trim().slice(0, 60); }
    if (b.icon !== undefined && String(b.icon).trim() !== p.icon) { p.icon = String(b.icon).trim().slice(0, 8) || '🔗'; changes.push('icon'); }
    if (b.logo !== undefined && String(b.logo).trim() !== (p.logo || '')) {
      const lg = String(b.logo).trim().slice(0, 300);
      if (lg && !/^https:\/\/[^\s"'<>]+$/i.test(lg)) return res.status(400).json({ error: 'logo_must_be_https' });
      p.logo = lg; changes.push(lg ? 'logo' : 'logo removed');
    }
    if (Array.isArray(b.categories)) {
      const cats = [...new Set(b.categories.filter((c) => Partner.CATEGORIES.includes(c)))];
      if (!cats.length) return res.status(400).json({ error: 'category_required' });
      if (cats.join() !== (p.categories || []).join()) { changes.push('categories: ' + cats.join(', ')); p.categories = cats; }
    }
    if (b.url !== undefined) {
      const u = cleanUrl(b.url);
      if (u === null) return res.status(400).json({ error: 'bad_url' });
      if (u !== p.url) { changes.push('link: ' + (p.url || '—') + ' → ' + (u || '—')); p.url = u; }
    }
    if (b.cities && typeof b.cities === 'object') {
      const m = new Map();
      for (const [k, v] of Object.entries(b.cities)) {
        const ck = String(k).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim().slice(0, 40);
        const cu = cleanUrl(v);
        if (!ck || !cu) continue;
        m.set(ck, cu);
      }
      changes.push('city links: ' + (m.size ? [...m.keys()].join(', ') : 'none')); p.cities = m;
    }
    if (Array.isArray(b.countries)) {
      const cs = [...new Set(b.countries.map((c) => String(c).toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)))];
      if (cs.join() !== (p.countries || []).join()) { changes.push('countries: ' + (cs.join(', ') || 'all')); p.countries = cs; }
    }
    if (Array.isArray(b.sites)) {
      const ss = [...new Set(b.sites.filter((x) => Partner.SITES.includes(x)))];
      if (ss.join() !== (p.sites || []).join()) { changes.push('shown on: ' + (ss.join(', ') || 'both')); p.sites = ss; }
    }
    if (b.templates && typeof b.templates === 'object') {
      const m = new Map();
      for (const [k, v] of Object.entries(b.templates)) {
        if (!Partner.CATEGORIES.includes(k)) continue;
        const u = cleanUrl(String(v || '').replace(/\{(from|to|where|start|end|adults)\}/g, 'X'));   /* validate the URL shape */
        if (u === null) return res.status(400).json({ error: 'bad_url' });
        if (u) m.set(k, String(v).trim().slice(0, 600));
      }
      const before = JSON.stringify(Object.fromEntries(p.templates || [])), after = JSON.stringify(Object.fromEntries(m));
      if (before !== after) { changes.push('search links: ' + ([...m.keys()].join(', ') || 'none')); p.templates = m; }
    }
    if (typeof b.active === 'boolean' && b.active !== p.active) {
      if (b.active && !p.url) return res.status(400).json({ error: 'link_required' });
      changes.push(b.active ? 'ACTIVATED' : 'DEACTIVATED'); p.active = b.active;
    }
    if (isNew && !p.categories.length) return res.status(400).json({ error: 'category_required' });
    if (!isNew && !changes.length) return res.json({ ok: true, unchanged: true, partner: adminView(p, {}) });
    p.history.push({ by: who + ' (konsòl)', change: isNew ? 'created' + (changes.length ? ' · ' + changes.join(' · ') : '') : changes.join(' · ') });
    if (p.history.length > 50) p.history = p.history.slice(-50);
    await p.save();
    console.log('[PARTNERS] ' + key + ' ' + (isNew ? 'created' : 'changed') + ' by ' + who + ': ' + changes.join(' | '));
    res.json({ ok: true, created: isNew, partner: adminView(p, await clicksByPartner(30)) });
  } catch (e) { console.error('[PARTNERS]', e.message); res.status(500).json({ error: 'server' }); }
});

router.get('/admin/clicks', async (req, res) => {
  try {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const since = new Date(Date.now() - days * 86400000);
    const rows = await PartnerClick.aggregate([{ $match: { at: { $gte: since } } },
      { $group: { _id: { partner: '$partner', context: '$context' }, n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 500 }]);
    res.json({ since, clicks: rows.map((r) => ({ partner: r._id.partner, context: r._id.context, n: r.n })) });
  } catch (e) { res.status(500).json({ error: 'server' }); }
});

module.exports = router;
