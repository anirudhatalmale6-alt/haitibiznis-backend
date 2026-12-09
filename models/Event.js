const mongoose = require('mongoose');

const ticketSchema = new mongoose.Schema({
  name: { type: String, required: true },
  price: { type: Number, default: 0 },
  qty: { type: Number, default: 100 },
  sold: { type: Number, default: 0 },
  saleStart: String,
  saleEnd: String,
  desc: String
}, { _id: true });

/* Who is coming to a free event.
 *
 * The Academy director's third point: a free workshop should not drag people through a
 * ticket purchase to say they will be there. Two buttons, yes or no. A "no" is
 * kept rather than thrown away - for a training course, knowing that thirty
 * people were asked and eight declined is the difference between planning for
 * eight and printing thirty handouts.
 *
 * Keyed on phone: the same person tapping Yes then No then Yes again is one
 * attendee who changed their mind, not three rows. */
const rsvpSchema = new mongoose.Schema({
  name: { type: String, default: '' },
  phone: { type: String, default: '' },
  phoneKey: { type: String, default: '' },
  response: { type: String, enum: ['yes', 'no'], required: true },
  guests: { type: Number, default: 1 },
  /* 🚨 25 Sep, Jeffery: "When an attendee RSVP +1 or 2 they should the option
     to put the name of the extra people."
     Jennifer's workshop is how this came up - 22 answers, 26 people. A number
     tells the organiser how many chairs; it does not tell the person on the
     door who is allowed through. Optional on purpose: nobody is blocked from
     saying yes because they have not asked a friend's surname yet. */
  guestNames: { type: [String], default: [] },
  checkedInAt: { type: Date },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
}, { _id: true });

/* Sponsors of THIS event (29 Oct 2026).
 *
 * Jeffery: "our original plan included the option to display sponsors' logos
 * directly on the tickets issued to attendees." It existed once, as a fixed
 * "Sponsors Officiels" strip on the Box to Box ticket (March 2026); here it
 * belongs to each event, set by its organiser.
 *
 * The logo is kept exactly as the organiser uploaded it (the page only scales
 * it down to fit) and is drawn as an image on the ticket and the flyers - never
 * redrawn by the AI. Capped in count and size because every logo travels with
 * the event document. */
const SPONSOR_LOGO = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const sponsorSchema = new mongoose.Schema({
  name: { type: String, trim: true, maxlength: 60, default: '' },
  /* 4 Nov 2026 (Jeffery: "Main Sponsor, Gold Sponsor, Silver Sponsor, Official Partners"): the level decides the
     size and order on the ticket and the event page. Older sponsors have none = shown as before (one row). */
  tier: { type: String, enum: ['main', 'gold', 'silver', 'partner', ''], default: '' },
  logo: {
    type: String, required: true,
    validate: {
      validator: function (v) { return typeof v === 'string' && v.length <= 200000 && SPONSOR_LOGO.test(v); },
      message: 'Sponsor logo must be a PNG, JPEG or WebP image under 150 KB'
    }
  },
  link: { type: String, trim: true, maxlength: 200, default: '' }
}, { _id: false });

const eventSchema = new mongoose.Schema({
  title: { type: String, required: true },
  type: { type: String, default: 'lòt' },
  typeLabel: String,
  typeEmoji: String,

  /* An event type the organiser typed themselves.
   *
   * The dropdown offers twenty-nine types, all written in Kreyol, and
   * typeLabel used to be frozen from that list at the moment the event was
   * created. So an organiser working in French picked from a Kreyol list and
   * published an event whose type stayed Kreyol on a French page - which is
   * what the Academy director reported.
   *
   * Two halves to the fix and this is the second one: when the organiser
   * writes their own type it is stored here and shown EXACTLY as typed, in
   * whatever language they wrote it, and never translated. The first half is
   * that the built-in types are now translated at display time from the `type`
   * key instead of being frozen into typeLabel at creation. */
  typeCustom: { type: String, trim: true, maxlength: 40, default: '' },
  gradient: String,
  tagBg: String,
  date: { type: String, required: true },
  startTime: String,
  endTime: String,
  location: String,
  onlineLink: String,
  description: String,
  organizer: String,
  organizerPhone: String,
  organizerEmail: String,
  hostedBy: String,
  flyerUrl: String,
  inviteImage: String,
  tickets: [ticketSchema],
  /* 16 Oct 2026: a short lock so that only ONE buyer at a time is checked
     against the seats left (see routes/payments.js, lockTickets). Expires by
     itself after a few seconds, so a crash can never freeze sales. */
  ticketLock: { type: Date, default: null },
  /* Dec 2026 - Tikè Lakay USA (built 5 Nov, approved 8 Dec): WHERE the event happens decides how it is paid, not
     where the buyer is. Haiti = MonCash/NatCash/card in HTG; anywhere else = card ONLY, in USD, and NO Ajan
     commission (Jeffery: "We will not use the Ajan model outside Haiti"). Set by Event.applyMarket() on
     create/update - never trusted from the browser. Old events = HT/HTG. */
  country: { type: String, default: 'HT', match: /^[A-Z]{2}$/ },
  currency: { type: String, enum: ['HTG', 'USD'], default: 'HTG' },
  /* the city, for the homepage filter ("Miami", "New York", "Pòtoprens"...): a short label, the place stays in location */
  city: { type: String, default: '', maxlength: 60, trim: true },
  /* Organizer payouts outside the platform (Zelle / bank / MonCash), recorded by Jennifer from her console
     after the event. The money itself is sent by HaitiBiznis; this is the record of it. */
  payouts: [{
    _id: false,
    method: { type: String, enum: ['zelle', 'bank', 'moncash', 'natcash', 'other'] },
    amount: Number,
    currency: { type: String, enum: ['HTG', 'USD'] },
    date: String,                       // YYYY-MM-DD the money was sent
    reference: { type: String, maxlength: 80 },
    status: { type: String, enum: ['pending', 'paid'], default: 'paid' },
    note: { type: String, maxlength: 200 },
    by: { type: String, maxlength: 60 },
    at: { type: Date, default: Date.now }
  }],
  paymentMethods: {
    moncash: { type: Boolean, default: false },
    natcash: { type: Boolean, default: false },
    card: { type: Boolean, default: false },
    manual: { type: Boolean, default: false }
  },
  moncashNumber: String,
  natcashNumber: String,
  // The code a helper on the door types once to be allowed to mark tickets
  // used. It is per event on purpose: the console code opens escrow, refunds
  // and driver approval, and none of that belongs in a volunteer's pocket.
  doorCode: { type: String },
  koutyeEnabled: { type: Boolean, default: false },
  /* 6 Nov 2026, Jeffery: LajanMaker Academy's OWN paid training events - the Ajan earns 30% of the training price
     (1,000 HTG -> 300 HTG), paid out of LajanMaker's ticket revenue, NOT out of the 7.5% Tikè Lakay fee. Every
     other event keeps the standard 1.5%. Switched only by an administrator (console code, events.js
     /:id/training-commission); an organizer's create/edit can never set it. */
  trainingCommission: {
    enabled: { type: Boolean, default: false },
    setBy: { type: String, default: '' },
    setAt: { type: Date }
  },
  creatorPct: { type: Number, default: 0 },
  status: { type: String, enum: ['draft', 'published', 'cancelled'], default: 'published' },
  /* 24 Nov 2026: an APPOINTMENT page attached to a MyPlopPlop service shop ("Pran Randevou" on the shop lists it).
     Set ONLY by the server after MyPlopPlop confirmed the shop's booking code (or copied from a page that was). */
  storeSlug: { type: String, index: true },
  storeName: String,
  views: { type: Number, default: 0 },

  rsvps: [rsvpSchema],

  sponsors: {
    type: [sponsorSchema], default: [],
    validate: { validator: function (v) { return !v || v.length <= 8; }, message: 'At most 8 sponsors' }
  },

  /* The code that lets the organiser manage their OWN event.
   *
   * The Academy director's second point was that a published event cannot be deleted. The
   * reason is not a missing button. PUT and DELETE on an event take the
   * console code - the same code that opens escrow, refunds and driver
   * approval - because an event carries the organiser's MonCash number and
   * anybody who could edit one could redirect somebody else's takings to
   * themselves. So the routes were locked, correctly, and locked to him alone.
   *
   * An organiser needs to delete their own mistake without being handed the
   * keys to the platform. This is that: generated once when the event is
   * created, returned once, never stored in the clear. His console code still
   * opens everything, so he remains able to remove anything.
   *
   * ⛔ Events created before this existed have no manage code and never will -
   * there is nobody to hand it to who can be shown to be the organiser. Those
   * stay console-code-only, which is where they already were. */
  manageSalt: { type: String, select: false },
  manageHash: { type: String, select: false },

  createdAt: { type: Date, default: Date.now }
});

const crypto = require('crypto');
const MANAGE_ROUNDS = 100000;

/* Six characters from an alphabet with no O/0 and no I/1/l in it. This gets
   read off one phone screen and typed into another by someone standing up. */
const MANAGE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

eventSchema.statics.newManageCode = function () {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += MANAGE_ALPHABET[bytes[i] % MANAGE_ALPHABET.length];
  return out;
};

function normManage(raw) {
  return String(raw || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

eventSchema.methods.setManageCode = function (raw) {
  const norm = normManage(raw);
  if (norm.length < 6) {
    const e = new Error('A manage code needs at least 6 letters or numbers');
    e.status = 400;
    throw e;
  }
  this.manageSalt = crypto.randomBytes(16).toString('hex');
  this.manageHash = crypto.pbkdf2Sync(norm, this.manageSalt, MANAGE_ROUNDS, 32, 'sha256').toString('hex');
};

eventSchema.methods.checkManageCode = function (raw) {
  if (!this.manageSalt || !this.manageHash) return false;
  const norm = normManage(raw);
  if (!norm) return false;
  const got = crypto.pbkdf2Sync(norm, this.manageSalt, MANAGE_ROUNDS, 32, 'sha256').toString('hex');
  const a = Buffer.from(got, 'utf8');
  const b = Buffer.from(this.manageHash, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

eventSchema.index({ status: 1, date: -1 });
eventSchema.index({ type: 1 });

eventSchema.index({ country: 1, city: 1, status: 1, date: -1 });

/* body = what the organizer sent; existing = the stored event on an update. Returns an error string or null. */
eventSchema.statics.applyMarket = function (body, existing) {
  const raw = body.country !== undefined ? body.country : (existing && existing.country) || 'HT';
  const country = String(raw || 'HT').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return 'country_invalid';
  body.country = country;
  body.currency = country === 'HT' ? 'HTG' : 'USD';
  if (country !== 'HT') {
    body.paymentMethods = { moncash: false, natcash: false, card: true, manual: false };
    body.koutyeEnabled = false;          // no Ajan outside Haiti
  }
  if (body.city !== undefined) body.city = String(body.city || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return null;
};
module.exports = mongoose.model('Event', eventSchema);
