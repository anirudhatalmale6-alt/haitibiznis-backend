/* One tap on a partner link (Tikè Lakay partners). Counts only: no IP, no device, no buyer. */
const mongoose = require('mongoose');
const s = new mongoose.Schema({
  partner: { type: String, required: true, maxlength: 30 },
  event: { type: mongoose.Schema.Types.ObjectId, ref: 'Event' },
  context: { type: String, enum: ['event', 'ticket', 'home', 'toupatou', ''], default: '' },
  category: { type: String, maxlength: 20, default: '' },
  at: { type: Date, default: Date.now, index: true }
});
module.exports = mongoose.model('PartnerClick', s);
