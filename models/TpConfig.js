/* TouPaTou - Travelpayouts settings (Dec 2026). ONE document (key 'main').
   The API token is entered by Jeffery/Jennifer in the console and kept here ENCRYPTED (AES-256-GCM, key derived
   from INTERNAL_SERVICE_KEY). It is never sent back to any browser - the console only sees "set / ends with …1234". */
const mongoose = require('mongoose');
const s = new mongoose.Schema({
  key: { type: String, default: 'main', unique: true },
  tokenEnc: { type: String, default: '' },
  tokenTail: { type: String, default: '' },
  marker: { type: String, default: '819670' },
  trs: { type: String, default: '614520' },
  history: { type: [{ _id: false, at: { type: Date, default: Date.now }, by: String, change: String }], default: [] }
}, { timestamps: true });
module.exports = mongoose.model('TpConfig', s);
