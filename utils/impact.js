/* Impact.com PARTNER API v16 - READ-ONLY helper (Dec 2026).
   Auth: HTTP Basic, Account SID = username, Auth Token = password. Base https://api.impact.com/Mediapartners/{SID}/.
   Only GET calls here: nothing in this file creates or changes anything in the Impact account. */
const tp = require('./tpData');
const ImpactConfig = require('../models/ImpactConfig');
const BASE = 'https://api.impact.com/Mediapartners/';
let credCache = { c: null, at: 0 };

async function getCreds() {
  if (process.env.IMPACT_SID && process.env.IMPACT_TOKEN) return { sid: process.env.IMPACT_SID, token: process.env.IMPACT_TOKEN };
  if (credCache.c && Date.now() - credCache.at < 60000) return credCache.c;
  const c = await ImpactConfig.findOne({ key: 'main' }).lean();
  const out = c && c.sidEnc && c.tokenEnc ? { sid: tp.dec(c.sidEnc), token: tp.dec(c.tokenEnc) } : null;
  credCache = { c: out && out.sid && out.token ? out : null, at: Date.now() };
  return credCache.c;
}
function resetCreds() { credCache = { c: null, at: 0 }; }

async function impactGet(creds, path, query) {
  const u = new URL(BASE + encodeURIComponent(creds.sid) + '/' + path);
  Object.entries(query || {}).forEach(([k, v]) => { if (v !== undefined && v !== '') u.searchParams.set(k, String(v)); });
  const r = await fetch(u, { headers: { Authorization: 'Basic ' + Buffer.from(creds.sid + ':' + creds.token).toString('base64'), Accept: 'application/json' },
    signal: AbortSignal.timeout(20000) });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch (e) { /* not JSON */ }
  if (!r.ok) { const e = new Error('impact_' + r.status); e.status = r.status; e.detail = (j && (j.Message || j.message)) || text.slice(0, 200); throw e; }
  return j || {};
}
const total = (j, key) => Number(j['@total'] || j['@numrecords'] || (Array.isArray(j[key]) ? j[key].length : 0)) || 0;

/* what the account can actually use today: joined programs, catalogs, promo codes, promotions, reports */
async function audit(creds) {
  const out = { at: new Date().toISOString() };
  const step = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out[name] = { error: e.message, status: e.status || 0, detail: e.detail || '' }; } };
  await step('programs', async () => {
    const j = await impactGet(creds, 'Campaigns', { PageSize: 200 });
    const list = (j.Campaigns || []).map((c) => ({ id: c.CampaignId || c.Id, name: c.CampaignName || c.Name, advertiser: c.AdvertiserName || '',
      status: c.ContractStatus || c.Status || '', url: c.CampaignUrl || '', trackingLink: c.TrackingLink || '', deeplinks: c.AllowsDeeplinking === true || c.AllowsDeeplinking === 'true' }));
    return { total: total(j, 'Campaigns'), list };
  });
  await step('catalogs', async () => { const j = await impactGet(creds, 'Catalogs', { PageSize: 100 });
    return { total: total(j, 'Catalogs'), list: (j.Catalogs || []).map((c) => ({ id: c.Id, name: c.Name, campaign: c.CampaignName || c.CampaignId || '', items: c.NumberOfItems || c.ItemCount || '' })) }; });
  await step('promoCodes', async () => { const j = await impactGet(creds, 'PromoCodes', { PageSize: 100 });
    return { total: total(j, 'PromoCodes'), sample: (j.PromoCodes || []).slice(0, 10).map((p) => ({ code: p.Code, campaign: p.CampaignName || p.CampaignId, ends: p.EndDate || '' })) }; });
  await step('promotions', async () => { const j = await impactGet(creds, 'Promotions', { PageSize: 100 });
    return { total: total(j, 'Promotions'), sample: (j.Promotions || []).slice(0, 10).map((p) => ({ name: p.Name, campaign: p.CampaignName || p.CampaignId, ends: p.EndDate || '' })) }; });
  await step('ads', async () => { const j = await impactGet(creds, 'Ads', { PageSize: 1 }); return { total: total(j, 'Ads') }; });
  await step('reports', async () => { const j = await impactGet(creds, 'Reports', { PageSize: 100 });
    return { total: total(j, 'Reports'), list: (j.Reports || []).slice(0, 40).map((r) => ({ id: r.Id, name: r.Name })) }; });
  return out;
}
module.exports = { getCreds, resetCreds, impactGet, audit };
