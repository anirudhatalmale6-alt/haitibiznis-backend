/* Is international (USD) ticket selling open? OFF by default. 20-second cache so a sale does not cost a DB read. */
const TikeSetting = require('../models/TikeSetting');
let cache = { at: 0, on: false };
async function intlSalesOn() {
  if (process.env.TL_INTL_SALES === 'on') return true;
  if (Date.now() - cache.at < 20000) return cache.on;
  try { const d = await TikeSetting.findOne({ key: 'intl_sales' }).lean(); cache = { at: Date.now(), on: !!(d && d.on) }; }
  catch (e) { cache = { at: Date.now(), on: false }; }            /* fail closed */
  return cache.on;
}
function forget() { cache = { at: 0, on: false }; }
module.exports = { intlSalesOn, forget };
