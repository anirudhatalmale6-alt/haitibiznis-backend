/* TouPaTou - Impact.com partner API credentials (Dec 2026). ONE document (key 'main').
   Jeffery created the token "TouPaTou Global API" (API v16). Account SID + Auth Token are typed in the console,
   tested against Impact, and stored ENCRYPTED (same AES-256-GCM as Travelpayouts). Never sent back to a browser. */
const mongoose = require('mongoose');
const s = new mongoose.Schema({
  key: { type: String, default: 'main', unique: true },
  sidEnc: { type: String, default: '' },
  sidHint: { type: String, default: '' },
  tokenEnc: { type: String, default: '' },
  tokenTail: { type: String, default: '' },
  history: { type: [{ _id: false, at: { type: Date, default: Date.now }, by: String, change: String }], default: [] }
}, { timestamps: true });
module.exports = mongoose.model('ImpactConfig', s);
