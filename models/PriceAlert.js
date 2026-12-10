/* TouPaTou price-drop alerts (Dec 2026, Jeffery: "email and WhatsApp price-drop alerts").
   Only people who ASKED for an alert get one (consent stored). Every message carries a one-tap stop link. */
const mongoose = require('mongoose');
const s = new mongoose.Schema({
  origin: { type: String, required: true }, destination: { type: String, required: true },
  month: { type: String, required: true },                     /* YYYY-MM the traveller is watching */
  currency: { type: String, default: 'usd' },
  email: { type: String, default: '' }, phone: { type: String, default: '' }, lang: { type: String, default: 'en' },
  baseline: { type: Number, default: 0 },                       /* cheapest price at sign-up / at the last alert */
  lastPrice: { type: Number, default: 0 },
  active: { type: Boolean, default: true },
  stopToken: { type: String, required: true },
  consentAt: { type: Date, default: Date.now },
  lastCheckedAt: Date, notifiedAt: Date, notifyCount: { type: Number, default: 0 },
  lastResult: { type: String, default: '' }
}, { timestamps: true });
s.index({ active: 1, month: 1 });
module.exports = mongoose.model('PriceAlert', s);
