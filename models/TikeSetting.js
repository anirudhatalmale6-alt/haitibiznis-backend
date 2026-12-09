/* Tikè Lakay switches (Dec 2026). key 'intl_sales': international (USD) ticket sales ON/OFF.
   Jeffery: "International sales must remain OFF until I approve the final testing." OFF unless switched ON
   in the console (console code), with name + time logged. The env var TL_INTL_SALES=on still forces ON. */
const mongoose = require('mongoose');
const s = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  on: { type: Boolean, default: false },
  history: { type: [{ _id: false, at: { type: Date, default: Date.now }, by: String, on: Boolean }], default: [] }
}, { timestamps: true });
module.exports = mongoose.model('TikeSetting', s);
