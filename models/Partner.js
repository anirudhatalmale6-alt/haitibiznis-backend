/* ═══ AFFILIATE PARTNERS (Tikè Lakay USA, Dec 2026) ═══════════════════════════════════════════════════════════
   Jeffery: "Jennifer must be able to add, update, activate, or deactivate affiliate links independently. Include
   click tracking for Expedia and future approved partners such as Uber, Lyft, Booking.com, OpenTable, and others."
   One row per partner. The affiliate link is used EXACTLY as the partner gave it (no wrapper, no redirect), so the
   partner's own tracking is untouched; our click count is a beacon sent beside the click (PartnerClick).
   A homepage category tile appears only while it has at least one ACTIVE partner. Every change is logged. */
const mongoose = require('mongoose');
/* TouPaTou Luxury (11 Dec 2026): lux_* categories = the 8 luxury cards; a partner's per-category link goes in `templates` */
const LUX = ['lux_jets', 'lux_heli', 'lux_cars', 'lux_villas', 'lux_yachts', 'lux_estate', 'lux_vip', 'lux_concierge'];
const CATEGORIES = ['hotels', 'travel', 'flights', 'packages', 'rides', 'dining', 'experiences', 'entertainment', 'training', 'shopping', 'car_rental', 'transfers'].concat(LUX);
const SITES = ['tikelakay', 'toupatou'];      /* 9 Dec 2026: one approved link, shown on Tikè Lakay and/or TouPaTou */
const historySchema = new mongoose.Schema({ _id: false, at: { type: Date, default: Date.now }, by: String, change: String }, { _id: false });
const partnerSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, match: /^[a-z0-9-]{2,30}$/ },
  name: { type: String, required: true, maxlength: 60, trim: true },
  icon: { type: String, default: '🔗', maxlength: 8 },
  logo: { type: String, default: '', maxlength: 300, trim: true },                // 13 Dec: official brand logo (https image), shown instead of the icon
  categories: [{ type: String, enum: CATEGORIES }],
  url: { type: String, default: '', maxlength: 600, trim: true },                 // the approved affiliate link
  cities: { type: Map, of: String, default: {} },                                // optional city links: 'miami' -> url
  countries: [{ type: String, match: /^[A-Z]{2}$/ }],                             // [] = everywhere outside Haiti
  sites: [{ type: String, enum: SITES }],                                          // [] = both sites
  /* optional search links per category, for partners whose affiliate link can carry a search (TouPaTou):
     placeholders {from} {to} {where} {start} {end} {adults} - filled from the TouPaTou search form */
  templates: { type: Map, of: String, default: {} },
  active: { type: Boolean, default: false },
  sort: { type: Number, default: 50 },
  history: { type: [historySchema], default: [] }
}, { timestamps: true });
partnerSchema.statics.CATEGORIES = CATEGORIES;
partnerSchema.statics.LUX = LUX;
partnerSchema.statics.SITES = SITES;
/* the partners Jeffery listed (8 Dec): Expedia active with his approved link, the rest waiting for theirs */
partnerSchema.statics.SEED = [
  { key: 'expedia', name: 'Expedia', icon: '🏨', categories: ['hotels', 'travel'], url: 'https://expedia.com/affiliate/MEp8EvO', active: true, sort: 1 },
  { key: 'booking', name: 'Booking.com', icon: '🛏️', categories: ['hotels'], sort: 2 },
  { key: 'uber', name: 'Uber', icon: '🚗', categories: ['rides'], sort: 3 },
  { key: 'lyft', name: 'Lyft', icon: '🚕', categories: ['rides'], sort: 4 },
  { key: 'opentable', name: 'OpenTable', icon: '🍽️', categories: ['dining'], sort: 5 },
  { key: 'viator', name: 'Viator', icon: '🎟️', categories: ['experiences'], sort: 6 },
  { key: 'getyourguide', name: 'GetYourGuide', icon: '🧭', categories: ['experiences'], sort: 7 },
  { key: 'ticketmaster', name: 'Ticketmaster', icon: '🎤', categories: ['entertainment'], sort: 8 },
  { key: 'coursera', name: 'Coursera', icon: '🎓', categories: ['training'], sort: 9 },
  { key: 'udemy', name: 'Udemy', icon: '📚', categories: ['training'], sort: 10 },
  { key: 'discovercars', name: 'Discover Cars', icon: '🚙', categories: ['car_rental'], sort: 11 }
];
partnerSchema.statics.seedIfEmpty = async function () {
  if (await this.estimatedDocumentCount() > 0) return 0;
  const rows = this.SEED.map((p) => Object.assign({ history: [{ by: 'setup', change: 'created' + (p.active ? ' (active)' : '') }] }, p));
  await this.insertMany(rows, { ordered: false }).catch(() => {});
  return rows.length;
};
/* VOMOS approved 11 Dec 2026 (affiliate 2409, AffiliateWP ?aff=). Added ONCE if missing - after that the console owns it.
   campaign= shows in the VOMOS dashboard which TouPaTou card sent the customer. Shown on TouPaTou only. */
partnerSchema.statics.LUX_SEED = [
  { key: 'vomos', name: 'VOMOS', icon: '◆', categories: ['lux_jets', 'lux_cars', 'lux_villas', 'lux_yachts'], sites: ['toupatou'], sort: 1, active: true,
    url: 'https://vomos.com/aff/2409/',
    templates: { lux_jets: 'https://vomos.com/instant-quote/?aff=2409&campaign=toupatou-jets',
      lux_cars: 'https://vomos.com/luxury-car-rentals/?aff=2409&campaign=toupatou-cars',
      lux_villas: 'https://vomos.com/home-rentals/?aff=2409&campaign=toupatou-villas',
      lux_yachts: 'https://vomos.com/yacht-charters/?aff=2409&campaign=toupatou-yachts' } }
];
/* Viator approved 11 Dec 2026 (Jeffery sent pid P00337227 / mcid 42383). Filled in ONLY while the seeded Viator row is still
   empty (no link) - once Jennifer edits it, the console owns it. Powers Experiences (incl. Haiti), Helicopters and VIP. */
const VI = 'pid=P00337227&mcid=42383&medium=link';
partnerSchema.statics.VIATOR = {
  url: 'https://www.viator.com/?' + VI + '&campaign=toupatou-global',
  categories: ['experiences', 'lux_heli', 'lux_vip'],
  templates: { experiences: 'https://www.viator.com/searchResults/all?text={where}&' + VI + '&campaign=toupatou-exp',
    lux_heli: 'https://www.viator.com/searchResults/all?text=helicopter%20tour&' + VI + '&campaign=toupatou-heli',
    lux_vip: 'https://www.viator.com/searchResults/all?text=VIP%20private%20tour&' + VI + '&campaign=toupatou-vip' }
};
/* Airport transfers (Jeffery 13 Dec, his Travelpayouts links, marker 819670). One row per link: the "-tl" rows carry the
   links he made for tikelakay.com, the others TouPaTou's. Intui: one link, both sites. Added ONCE if missing; console owns them. */
partnerSchema.statics.TRANSFER_SEED = [
  { key: 'gettransfer', name: 'GetTransfer', icon: '🚖', url: 'https://gettransfer.tpk.lu/IKRgRN8y', sites: ['toupatou'], sort: 20 },
  { key: 'kiwitaxi', name: 'Kiwitaxi', icon: '🚕', url: 'https://kiwitaxi.tpk.lu/ar5Ryi6C', sites: ['toupatou'], sort: 21 },
  { key: 'welcomepickups', name: 'Welcome Pickups', icon: '🧳', url: 'https://tpk.lu/fSRStw2p', sites: ['toupatou'], sort: 22 },
  { key: 'intui', name: 'Intui.travel', icon: '🚐', url: 'https://intui.tpk.lu/T20GtbNF', sites: [], sort: 23 },
  { key: 'gettransfer-tl', name: 'GetTransfer', icon: '🚖', url: 'https://gettransfer.tpk.lu/qn7hVfZd', sites: ['tikelakay'], sort: 24 },
  { key: 'kiwitaxi-tl', name: 'Kiwitaxi', icon: '🚕', url: 'https://kiwitaxi.tpk.lu/qxT8gjih', sites: ['tikelakay'], sort: 25 },
  { key: 'welcomepickups-tl', name: 'Welcome Pickups', icon: '🧳', url: 'https://tpk.lu/OWFYghS4', sites: ['tikelakay'], sort: 26 }
];
/* 15 Dec 2026: DiscoverCars (his own affiliate link, a_aid=TouPaTouGlobal), car rental on TouPaTou AND Tikè Lakay. Added once. */
partnerSchema.statics.CAR_SEED = { key: 'discovercars', name: 'Discover Cars', icon: '🚙', categories: ['car_rental'], url: 'https://www.discovercars.com/?a_aid=TouPaTouGlobal',
  logo: 'https://toupatou.global/assets/brands/discovercars.svg', sites: [], active: true, sort: 15 };
partnerSchema.statics.ensureLuxury = async function () {
  let n = 0;
  const LOGO = { gettransfer: 'gettransfer.svg', kiwitaxi: 'kiwitaxi.svg', welcomepickups: 'welcomepickups.svg', intui: 'intui.svg' };
  for (const k of Object.keys(LOGO)) {          /* official logos (from the Travelpayouts brand pages), hosted on toupatou.global; only fills an empty logo */
    const logo = 'https://toupatou.global/assets/brands/' + LOGO[k];
    n += (await this.updateMany({ key: { $in: [k, k + '-tl'] }, $or: [{ logo: '' }, { logo: null }, { logo: { $exists: false } }] }, { $set: { logo } }).catch(() => ({ modifiedCount: 0 }))).modifiedCount || 0;
  }
  /* the "Discover Cars" placeholder (seeded empty, 9 Dec) gets his link + logo, switched ON - only while it has no link yet */
  const C = this.CAR_SEED;
  n += (await this.updateOne({ key: C.key, $or: [{ url: '' }, { url: null }] },
    { $set: { url: C.url, active: true, categories: C.categories }, $push: { history: { by: 'setup', change: 'link set + ON · DiscoverCars affiliate link from Jeffery, 15 Dec 2026' } } })
    .catch(() => ({ modifiedCount: 0 }))).modifiedCount || 0;
  if (!(await this.exists({ key: C.key }))) await this.create(Object.assign({ history: [{ by: 'setup', change: 'created (active) · DiscoverCars, 15 Dec 2026' }] }, C)).then(() => n++).catch(() => {});
  n += (await this.updateMany({ key: C.key, $or: [{ logo: '' }, { logo: null }, { logo: { $exists: false } }] }, { $set: { logo: C.logo } }).catch(() => ({ modifiedCount: 0 }))).modifiedCount || 0;
  for (const p of this.TRANSFER_SEED) {
    if (await this.exists({ key: p.key })) continue;
    await this.create(Object.assign({ categories: ['transfers'], active: true, logo: 'https://toupatou.global/assets/brands/' + p.key.replace(/-tl$/, '') + '.svg', history: [{ by: 'setup', change: 'created (active) · Travelpayouts transfer link from Jeffery, 13 Dec 2026' }] }, p)).then(() => n++).catch(() => {});
  }
  const v = await this.findOne({ key: 'viator' });
  if (v && !v.url) {
    const V = this.VIATOR;
    v.url = V.url; v.categories = V.categories; v.templates = new Map(Object.entries(V.templates)); v.sites = ['toupatou']; v.active = true;
    v.history.push({ by: 'setup', change: 'ACTIVATED · Viator affiliate P00337227 approved (Jeffery 11 Dec 2026) · experiences + lux_heli + lux_vip' });
    await v.save().then(() => n++).catch(() => {});
  }
  for (const p of this.LUX_SEED) {
    if (await this.exists({ key: p.key })) continue;
    await this.create(Object.assign({ history: [{ by: 'setup', change: 'created (active) · VOMOS affiliate 2409 approved, Jeffery 11 Dec 2026' }] }, p)).then(() => n++).catch(() => {});
  }
  return n;
};
partnerSchema.methods.publicView = function () {
  return { key: this.key, name: this.name, icon: this.icon, logo: this.logo || '', categories: this.categories, url: this.url,
           cities: Object.fromEntries(this.cities || []), countries: this.countries || [], sites: this.sites || [],
           templates: Object.fromEntries(this.templates || []) };
};
module.exports = mongoose.model('Partner', partnerSchema);
