const mongoose = require('mongoose');

const transactionSchema = new mongoose.Schema({
  event: { type: mongoose.Schema.Types.ObjectId, ref: 'Event', required: true },
  ticketName: { type: String, required: true },
  ticketPrice: { type: Number, required: true },
  qty: { type: Number, default: 1 },
  totalAmount: { type: Number, required: true },
  platformFee: { type: Number, default: 0 },
  /* Dec 2026 (Tikè Lakay USA): HTG for events in Haiti, USD (card only) for events abroad - from the event, never the browser */
  currency: { type: String, enum: ['HTG', 'USD'], default: 'HTG' },
  referenceId: { type: String, required: true, unique: true },
  sipTransactionId: { type: String },
  // 'free' belongs here: buy-ticket writes it for a zero-price ticket, and
  // without it mongoose refused the save, so a free RSVP answered 500 and no
  // free ticket could ever be issued at all.
  paymentMethod: { type: String, enum: ['moncash', 'natcash', 'card', 'all', 'free'] },
  status: { type: String, enum: ['pending', 'completed', 'failed', 'refunded'], default: 'pending' },
  /* 6 Nov 2026: which Ajan rule paid this ticket, fixed at the confirmed payment: 'ticket' = 1.5% from the 7.5%
     fee, 'training30' = 30% of the price from the organizer's (LajanMaker's) revenue. */
  commissionPlan: { type: String },
  /* e.g. "not_certified KB-XXXX": a 30% training sale whose Ajan had no active LajanMaker badge -> standard 1.5% */
  commissionNote: { type: String },
  /* 6 Nov 2026: a ticket refunded from the console (money sent back first, then recorded with its reference) */
  refundedAt: { type: Date },
  refundRef: { type: String },
  refundBy: { type: String },
  refundNote: { type: String },
  commissionReversal: { type: mongoose.Schema.Types.Mixed },
  buyerName: { type: String },
  buyerPhone: { type: String },
  buyerEmail: { type: String },
  paymentUrl: { type: String },
  paidAt: { type: Date },
  // Checking a ticket and using it are different acts. Without these three the
  // door could only ever say "this is paid", so one photograph of one valid
  // ticket walked as many people in as it was shown to. usedAt is written once
  // and never overwritten; useCount counts every accepted scan, so a second
  // scan is visible instead of silent.
  usedAt: { type: Date },
  usedBy: { type: String },
  useCount: { type: Number, default: 0 },
  /* 29 Oct 2026: the SECRET in the QR code. Random, made the first time the
     ticket is shown after activation (2 h before the event), never sent
     before that and never part of any ticket read (select:false). The ticket
     number (referenceId) is printed on the ticket in plain text, so it can no
     longer be what lets somebody in. */
  qrToken: { type: String, select: false, index: { unique: true, sparse: true } },
  /* 4 Nov 2026 (Jeffery: "One unique QR code per attendee"): a purchase of N > 1 tickets gets N passes, each with its
     own QR, scanned on its own. Made once, at activation. A ticket that already received a single group QR
     (qrToken) before this keeps it - nobody's ticket changes under them. */
  passes: {
    type: [{ _id: false, n: Number, token: String, usedAt: Date, usedBy: String, useCount: { type: Number, default: 0 } }],
    select: false, default: undefined
  },
  koutyeCode: { type: String },
  /* 4 Nov 2026 (Jeffery: "ALL SALES FINAL ... Customers must acknowledge the policy before payment"):
     when the buyer ticked the final-sale box, and which wording he saw. Required for every paid ticket. */
  finalSaleAcceptedAt: Date,
  finalSaleVersion: String,

  // Whether the buyer was actually SENT their ticket, and if not, why.
  //
  // A ticket bought on 10 September was paid for and never delivered, and
  // nothing anywhere recorded that fact - the transaction looked identical to
  // one that had arrived safely. "Sent" has to be a thing the system knows,
  // otherwise the only way to discover a silent failure is a buyer
  // complaining, which is how this one was found.
  //
  // deliveredAt is set once, on the first successful send. deliveryError keeps
  // the last reason a send did not happen, including the honest one where no
  // WhatsApp credentials are configured at all.
  deliveredAt: { type: Date },
  deliveryChannel: { type: String },
  deliveryError: { type: String },

  /* What happened to the agent commission for this ticket. Mongoose is strict
     by default, so without these four the write in creditAgent() is silently
     DISCARDED and a commission that never happened looks identical to one that
     did. The reason is kept even when nothing was paid - "no_active_referral"
     is the answer to "why did my agent not get this one". */
  /* Cards go through Stripe, wallets through SolutionIP. The presence of a
     stripeSessionId is what tells reconcile() which one to ask. */
  stripeSessionId: { type: String, index: true },
  stripePaymentIntent: { type: String },
  paidAmount: { type: Number },
  paidCurrency: { type: String },

  commissionResult: { type: String },
  commissionAmount: { type: Number, default: 0 },
  commissionAgent: { type: String },
  commissionCheckedAt: { type: Date },
  deliveryAttempts: { type: Number, default: 0 },

  // The last eight digits of buyerPhone, which is how a buyer finds their own
  // ticket again. Stored separately because one person's number gets typed as
  // "31234567", "+509 3123 4567" and "509-3123-4567" over the months, and a
  // lookup comparing the raw strings finds none of them.
  phoneKey: { type: String, index: true }
}, { timestamps: true });

transactionSchema.index({ 'passes.token': 1 }, { unique: true, sparse: true });
module.exports = mongoose.model('Transaction', transactionSchema);
