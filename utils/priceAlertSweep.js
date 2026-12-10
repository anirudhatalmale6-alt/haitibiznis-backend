/* TouPaTou price-drop alerts - the sender (Dec 2026).
   Every 6 h: for each active alert, the cheapest "from" price of its route + month (Travelpayouts Data API). When
   it is at least 5% AND $10 under the last price we told them about, we write: email (Brevo, utils/mailer) and/or
   WhatsApp (approved template 'toupatou_price_drop' only - Meta refuses free text to someone who has not written
   to us). At most one message per alert per 24 h; alerts end by themselves when their month has passed. */
const PriceAlert = require('../models/PriceAlert');
const tp = require('./tpData');
const mailer = require('./mailer');
const { wrapEmail, esc } = require('./deliver');
const { sendWhatsApp, configured: waConfigured } = require('./whatsappSend');

const EVERY_MS = 6 * 3600 * 1000, BATCH = 300, TEMPLATE = 'toupatou_price_drop';
const SITE = () => process.env.TOUPATOU_URL || 'https://haitibiznis.com/toupatou/';
const link = (a) => SITE() + '?alert=' + a._id + '.' + a.stopToken;

const TXT = {
  ht: { setS: 'Alèt pri anrejistre', setH: 'N ap veye pri a pou ou', setB: 'N ap voye yon mesaj ba ou lè pri vòl sa a bese.', now: 'Kounye a apati', see: 'Gade vòl yo', stop: 'Pou kanpe alèt la: louvri lyen an epi peze "Kanpe alèt la".',
    dropS: 'Pri a bese', dropB: 'Pri a bese pou vòl ou t ap veye a.', was: 'Anvan', around: 'Vè', note: 'Pri sa yo soti nan rechèch resan; pri yo chanje vit. Tcheke pri jodi a anvan ou rezève.' },
  fr: { setS: 'Alerte prix enregistrée', setH: 'Nous surveillons le prix pour vous', setB: 'Vous recevrez un message quand le prix de ce vol baisse.', now: 'Actuellement dès', see: 'Voir les vols', stop: 'Pour arrêter : ouvrez le lien et touchez « Arrêter l’alerte ».',
    dropS: 'Baisse de prix', dropB: 'Le prix du vol que vous surveillez a baissé.', was: 'Avant', around: 'Vers le', note: 'Prix issus de recherches récentes ; ils changent vite. Vérifiez le prix du jour avant de réserver.' },
  en: { setS: 'Price alert set', setH: 'We are watching the price for you', setB: 'We will message you when the price of this flight drops.', now: 'Currently from', see: 'See flights', stop: 'To stop: open the link and tap "Stop alert".',
    dropS: 'Price drop', dropB: 'The flight you are watching just got cheaper.', was: 'Before', around: 'Around', note: 'Prices come from recent searches and change fast. Check today’s live price before booking.' },
  es: { setS: 'Alerta de precio creada', setH: 'Vigilamos el precio por ti', setB: 'Te escribiremos cuando baje el precio de este vuelo.', now: 'Ahora desde', see: 'Ver vuelos', stop: 'Para detenerla: abre el enlace y toca «Detener alerta».',
    dropS: 'Bajó el precio', dropB: 'El vuelo que vigilas bajó de precio.', was: 'Antes', around: 'Alrededor del', note: 'Precios de búsquedas recientes; cambian rápido. Revisa el precio actual antes de reservar.' },
  pt: { setS: 'Alerta de preço criado', setH: 'Estamos de olho no preço', setB: 'Avisaremos quando o preço deste voo baixar.', now: 'Agora a partir de', see: 'Ver voos', stop: 'Para parar: abra o link e toque em "Parar alerta".',
    dropS: 'O preço baixou', dropB: 'O voo que você acompanha ficou mais barato.', was: 'Antes', around: 'Por volta de', note: 'Preços de buscas recentes; mudam rápido. Confira o preço atual antes de reservar.' }
};
const L = (a) => TXT[a.lang] || TXT.en;
const monthName = (m, lang) => { try { return new Date(m + '-15T12:00:00Z').toLocaleDateString({ ht: 'fr-FR', fr: 'fr-FR', es: 'es-ES', pt: 'pt-BR' }[lang] || 'en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }); } catch (e) { return m; } };
const dayName = (d, lang) => { try { return new Date(d + 'T12:00:00Z').toLocaleDateString({ ht: 'fr-FR', fr: 'fr-FR', es: 'es-ES', pt: 'pt-BR' }[lang] || 'en-US', { day: 'numeric', month: 'short', timeZone: 'UTC' }); } catch (e) { return d; } };

async function sendConfirmation(a) {
  if (!a.email || !mailer.configured()) return { sent: false };
  const t = L(a), route = a.origin + ' → ' + a.destination;
  const html = wrapEmail({ heading: '🔔 ' + t.setS, subheading: route + ' · ' + monthName(a.month, a.lang),
    bodyHtml: '<p>' + esc(t.setB) + '</p>' + (a.baseline ? '<p><b>' + esc(t.now) + ' $' + a.baseline + '</b></p>' : '') + '<p style="font-size:13px;color:#5A6B8A">' + esc(t.note) + '</p>',
    buttonText: t.see, buttonUrl: link(a), footer: esc(t.stop) + '<br>TouPaTou by HaitiBiznis' });
  return mailer.sendMail({ to: a.email, subject: 'TouPaTou · ' + t.setS + ': ' + route, html });
}

/* WhatsApp template - created once from the console, used only when Meta has APPROVED it */
const WA_LANGS = { en: 'en', fr: 'fr', es: 'es' };           /* ht → fr, pt → en */
const waLangFor = (lang) => (lang === 'ht' ? 'fr' : (WA_LANGS[lang] || 'en'));
const WA_BODY = {
  en: 'TouPaTou price alert ✈️ {{1}} is now from {{2}} (around {{3}}), was {{4}}. Prices change fast, so check the live price before booking.',
  fr: 'Alerte prix TouPaTou ✈️ {{1}} est maintenant à partir de {{2}} (vers le {{3}}), contre {{4}} avant. Les prix changent vite : vérifiez le prix du jour avant de réserver.',
  es: 'Alerta de precio TouPaTou ✈️ {{1}} ahora desde {{2}} (alrededor del {{3}}), antes {{4}}. Los precios cambian rápido: revisa el precio actual antes de reservar.'
};
const WA_BTN = { en: 'See flights or stop', fr: 'Voir ou arrêter', es: 'Ver o detener' };
const WA_FOOT = { en: 'You asked for this alert on TouPaTou', fr: 'Alerte demandée sur TouPaTou', es: 'Alerta pedida en TouPaTou' };
const GRAPH = () => 'https://graph.facebook.com/' + (process.env.WHATSAPP_API_VERSION || 'v23.0') + '/';
let waCache = { at: 0, ok: {} };
async function waTemplateStatus() {
  if (!process.env.WABA_ID || !process.env.WHATSAPP_TOKEN) return { configured: false, templates: [] };
  const r = await fetch(GRAPH() + process.env.WABA_ID + '/message_templates?name=' + TEMPLATE + '&fields=name,language,status,category', { headers: { Authorization: 'Bearer ' + process.env.WHATSAPP_TOKEN } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Meta ' + r.status + ' ' + JSON.stringify(j).slice(0, 200));
  const list = (j.data || []).filter((x) => x.name === TEMPLATE).map((x) => ({ language: x.language, status: x.status, category: x.category }));
  waCache = { at: Date.now(), ok: Object.fromEntries(list.filter((x) => x.status === 'APPROVED').map((x) => [x.language, true])) };
  return { configured: true, templates: list };
}
async function createWaTemplates() {
  if (!process.env.WABA_ID || !process.env.WHATSAPP_TOKEN) throw new Error('WhatsApp Business (WABA_ID / token) not configured on the server');
  const out = [];
  for (const lang of Object.keys(WA_BODY)) {
    const body = { name: TEMPLATE, language: lang, category: 'UTILITY', components: [
      { type: 'BODY', text: WA_BODY[lang], example: { body_text: [['PAP → MIA', '$249', '12 Jan', '$289']] } },
      { type: 'FOOTER', text: WA_FOOT[lang] },
      { type: 'BUTTONS', buttons: [{ type: 'URL', text: WA_BTN[lang], url: SITE() + '?alert={{1}}', example: [SITE() + '?alert=abc123.def456'] }] }] };
    const r = await fetch(GRAPH() + process.env.WABA_ID + '/message_templates', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.WHATSAPP_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    out.push({ language: lang, ok: r.ok, status: j.status || '', error: r.ok ? '' : ((j.error && (j.error.error_user_msg || j.error.message)) || ('HTTP ' + r.status)) });
  }
  waCache.at = 0;
  return { results: out };
}

async function notifyDrop(a, best, before) {
  const t = L(a), route = a.origin + ' → ' + a.destination, res = [];
  if (a.email && mailer.configured()) {
    const html = wrapEmail({ heading: '✈️ ' + t.dropS + ': $' + best.price, subheading: route,
      bodyHtml: '<p>' + esc(t.dropB) + '</p><p><b>$' + best.price + '</b> · ' + esc(t.around) + ' ' + esc(dayName(best.date, a.lang)) + '<br><span style="color:#5A6B8A">' + esc(t.was) + ': $' + before + '</span></p>' +
        '<p style="font-size:13px;color:#5A6B8A">' + esc(t.note) + '</p>',
      buttonText: t.see, buttonUrl: link(a), footer: esc(t.stop) + '<br>TouPaTou by HaitiBiznis' });
    const r = await mailer.sendMail({ to: a.email, subject: 'TouPaTou · ' + t.dropS + ': ' + route + ' $' + best.price, html });
    res.push('email:' + (r.sent ? 'sent' : (r.reason || 'failed')));
  }
  if (a.phone && waConfigured()) {
    if (Date.now() - waCache.at > 3600 * 1000) { try { await waTemplateStatus(); } catch (e) {} }
    const wl = waLangFor(a.lang);
    if (waCache.ok[wl]) {
      const r = await sendWhatsApp(a.phone, { template: TEMPLATE, lang: wl, bodyParams: [route, '$' + best.price, dayName(best.date, a.lang), '$' + before], urlSuffix: a._id + '.' + a.stopToken });
      res.push('whatsapp:' + (r.sent ? 'sent' : (r.reason || 'failed')));
    } else res.push('whatsapp:template not approved yet');
  }
  return res.join(' | ');
}

async function sweepOnce() {
  const now = new Date().toISOString().slice(0, 7);
  await PriceAlert.updateMany({ active: true, month: { $lt: now } }, { $set: { active: false, lastResult: 'month passed' } });
  const token = await tp.getToken(); if (!token) return { skipped: 'no token' };
  const list = await PriceAlert.find({ active: true }).sort({ lastCheckedAt: 1 }).limit(BATCH);
  const seen = new Map(); let sent = 0;
  for (const a of list) {
    const k = a.origin + a.destination + a.month;
    if (!seen.has(k)) { try { seen.set(k, tp.cheapest(await tp.tpGrouped(token, a.origin, a.destination, a.month, 'usd', { fresh: true }))); } catch (e) { seen.set(k, null); if (e.code === 'bad_token') break; } }
    const best = seen.get(k); a.lastCheckedAt = new Date();
    if (best) {
      a.lastPrice = best.price;
      if (!a.baseline) a.baseline = best.price;
      else if (best.price <= a.baseline * 0.95 && a.baseline - best.price >= 10 && (!a.notifiedAt || Date.now() - a.notifiedAt.getTime() > 24 * 3600 * 1000)) {
        const before = a.baseline;
        a.lastResult = await notifyDrop(a, best, before).catch((e) => 'error: ' + e.message);
        a.baseline = best.price; a.notifiedAt = new Date(); a.notifyCount += 1; sent++;
        if (a.notifyCount >= 12) { a.active = false; a.lastResult += ' | max alerts reached'; }
      }
    }
    await a.save();
  }
  return { checked: list.length, sent };
}
function startPriceAlertSweep() {
  const tick = () => sweepOnce().then((r) => { if (r && (r.sent || r.checked)) console.log('[ALERTS] sweep', JSON.stringify(r)); }).catch((e) => console.error('[ALERTS] sweep error:', e.message));
  setTimeout(tick, 120 * 1000);
  const t = setInterval(tick, EVERY_MS); if (t.unref) t.unref();
  console.log('TouPaTou price-alert sweep enabled (every 6 h)');
}
module.exports = { startPriceAlertSweep, sweepOnce, sendConfirmation, notifyDrop, waTemplateStatus, createWaTemplates, TXT };
