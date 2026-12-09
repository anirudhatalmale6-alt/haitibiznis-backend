const express = require('express');
const router = express.Router();
const Transaction = require('../models/Transaction');
const Event = require('../models/Event');

const { notifyAdmin } = require('../utils/notify');
const { paymentConfirmed, isConfirmed, askGateway } = require('../utils/verifyPayment');
const stripe = require('../utils/stripe');
const { sendTicketLink, phoneKey } = require('../utils/ticketDelivery');

const SIP_URL = process.env.SOLUTIONIP_URL || 'https://plopplop.solutionip.app';
const SIP_CLIENT = process.env.SOLUTIONIP_CLIENT_ID || 'pp_1ohu5zz2tcx';
/* Jeffery, 3 Oct 2026, setting the rule explicitly:
   "Change the Tikè Lakay service fee from 5% to 7.5% and add it on top of the
   ticket price. So if the organizer sets a ticket at 1,000 Gdes, the buyer pays
   1,075 Gdes and the organizer gets the full 1,000 Gdes."

   ⛔ ON TOP, not deducted - he confirmed the direction deliberately. The line
   below stays `total = subtotal + fee`.
   🔑 The referring agent's 3% comes OUT of this 7.5%, never on top of it; the
   split lives in myplopplop-backend/services/referral.js under 'tikelakay'. */
const PLATFORM_FEE_PCT = 0.075;
const TL_BASE = require('../utils/tlBase');

/* ═══ NO OVERSELLING (16 Oct 2026) ═════════════════════════════════════════
   Jeffery: "Preventing Tikè Lakay from overselling tickets when multiple
   customers pay simultaneously."
   The seat check used to compare `sold` only - and `sold` only moves when a
   payment CONFIRMS. So with 1 seat left, ten people could each open a MonCash
   page for it and all ten pay: ten tickets for one chair.
   Now:
     - an unpaid checkout HOLDS its seats for HOLD_MIN minutes (a MonCash page
       expires after 10; a card checkout is made to expire after 31), so seats
       left = qty - sold - held;
     - the check and the hold are done by ONE buyer at a time per event
       (lockTickets), so two people can never both take the last seat;
     - a checkout that fails or is abandoned frees its seats by itself (failed
       ones at once, abandoned ones when the hold runs out). */
const mongoose = require('mongoose');
const HOLD_MIN = 35;
const CARD_EXPIRY_SEC = 31 * 60;
const LOCK_MS = 8000;

async function lockTickets(eventId) {
  for (let i = 0; i < 60; i++) {
    const stamp = new Date(Date.now() + LOCK_MS);
    const got = await Event.findOneAndUpdate(
      { _id: eventId, $or: [{ ticketLock: null }, { ticketLock: { $exists: false } }, { ticketLock: { $lt: new Date() } }] },
      { $set: { ticketLock: stamp } });
    if (got) {
      let done = false;
      return async () => {
        if (done) return; done = true;
        await Event.updateOne({ _id: eventId, ticketLock: stamp }, { $set: { ticketLock: null } }).catch(() => {});
      };
    }
    await new Promise(r => setTimeout(r, 80 + Math.floor(Math.random() * 80)));
  }
  return null;
}

async function seatsHeld(eventId, ticketName) {
  const since = new Date(Date.now() - HOLD_MIN * 60000);
  const agg = await Transaction.aggregate([
    { $match: { event: new mongoose.Types.ObjectId(String(eventId)), ticketName,
                status: 'pending', createdAt: { $gte: since } } },
    { $group: { _id: null, n: { $sum: { $ifNull: ['$qty', 1] } } } }]);
  return agg.length ? agg[0].n : 0;
}

/* Haiti's wall clock, whatever its DST rule is that year - never a fixed UTC offset. */
function haitiNow() {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Port-au-Prince', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const g = (t) => (p.find((x) => x.type === t) || {}).value;
  return { day: g('year') + '-' + g('month') + '-' + g('day'), hm: g('hour') + ':' + g('minute') };
}
function hhmm(v) {
  const m = /^\s*(\d{1,2})\s*[:hH]\s*(\d{2})/.exec(String(v || ''));
  return m && +m[1] < 24 && +m[2] < 60 ? (m[1].padStart(2, '0') + ':' + m[2]) : null;
}
/* null = still on sale. Times compare as "HH:MM" strings, days as "YYYY-MM-DD" strings, both in Haiti time.
   - cancelled: never.
   - over: after the end time (an end before the start = it ends the next day); with no end time, at midnight - people
     buy at the door after the start.
   - an appointment slot: a ticket NAMED by its time ("10:00 — Masaj", "9h30") stops selling at that time, on that day. */
function salesClosed(event, ticketName) {
  if (event.status === 'cancelled') return { why: 'cancelled', msg: 'Evènman sa a anile. / This event was cancelled.' };
  const day = /^\d{4}-\d{2}-\d{2}/.test(String(event.date || '')) ? String(event.date).slice(0, 10) : null;
  if (!day) return null;
  const now = haitiNow(), st = hhmm(event.startTime), en = hhmm(event.endTime);
  let endDay = day, endHm = '23:59';
  if (en) { endHm = en; if (st && en < st) endDay = new Date(Date.parse(day + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10); }
  if (now.day > endDay || (now.day === endDay && now.hm > endHm)) {
    return { why: 'over', msg: 'Evènman sa a fini deja, nou pa ka achte tikè pou li ankò. / This event is over - tickets are no longer sold.' };
  }
  const slot = hhmm(ticketName);
  if (slot && now.day === day && now.hm >= slot) {
    return { why: 'slot_passed', msg: 'Lè sa a pase deja, chwazi yon lòt lè. / This time has already passed - please pick another time.' };
  }
  return null;
}

function genRef() {
  return 'TL-' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).substring(2, 6).toUpperCase();
}

/* Count the sale on the event, without the read-modify-write that used to be
 * here: two people paying at the same moment both loaded the event, both added
 * one, and the second save overwrote the first, so a sold ticket vanished. */
async function countSold(txn) {
  await Event.updateOne(
    { _id: txn.event, 'tickets.name': txn.ticketName },
    { $inc: { 'tickets.$.sold': txn.qty || 1 } }
  );
  /* Only possible if a payment is confirmed long after its hold ran out
     (gateway down for half an hour). The buyer paid, so they keep the ticket -
     but the organiser must hear about it, not discover it at the door. */
  try {
    const ev = await Event.findById(txn.event, { title: 1, tickets: 1 });
    const t = ev && ev.tickets.find(x => x.name === txn.ticketName);
    if (t && t.qty > 0 && t.sold > t.qty) {
      console.error('[TIKELAKAY OVERSOLD] ' + ev.title + ' / ' + t.name + ': ' + t.sold + ' sold for ' +
                    t.qty + ' places (late confirmation of ' + txn.referenceId + ')');
    }
  } catch (e) {}
}

/* ═══ 6 Nov 2026, Jeffery: "Handle refunds by reversing unpaid or pending commissions." ══════════════════════
   A paid ticket refunded from the console (console code). The money is sent back FIRST (MonCash/NatCash/card),
   then recorded here with its transfer reference. Once only (atomic completed -> refunded). The ticket stops
   opening the door (only 'completed' tickets scan), its place goes back on sale, and the Ajan engine reverses
   every commission line on this ticket that is not yet PAID; a line already paid out is reported back
   (alreadyPaid), never silently kept. */
async function reverseAgent(txn, why) {
  const key = process.env.INTERNAL_SERVICE_KEY;
  if (!key) return { reversed: 0, reason: 'no_service_key' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch(KOUTYE_API + '/api/referrals/reverse', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-internal-key': key },
      body: JSON.stringify({ transactionId: txn.referenceId, reason: why }), signal: controller.signal
    });
    const out = await r.json().catch(() => null);
    if (!r.ok || !out) return { reversed: 0, reason: 'engine_' + r.status };
    return out.result || { reversed: 0 };
  } catch (e) {
    return { reversed: 0, reason: 'engine_unreachable' };
  } finally { clearTimeout(timer); }
}
function adminTicketView(t, ev) {
  return { ref: t.referenceId, status: t.status, event: ev ? { _id: ev._id, title: ev.title, date: ev.date } : null,
    ticket: t.ticketName, qty: t.qty || 1, price: t.ticketPrice, total: t.totalAmount, fee: t.platformFee,
    currency: t.currency || 'HTG', method: t.paymentMethod, buyer: { name: t.buyerName || '', phone: t.buyerPhone || '' },
    paidAt: t.paidAt || null, usedAt: t.usedAt || null,
    commission: { plan: t.commissionPlan || '', note: t.commissionNote || '', result: t.commissionResult || '', amount: t.commissionAmount || 0, agent: t.commissionAgent || '' },
    refund: t.status === 'refunded' ? { at: t.refundedAt, ref: t.refundRef, by: t.refundBy, note: t.refundNote || '', reversal: t.commissionReversal || null } : null };
}

/* Mark a ticket paid, once. The find-and-update is the whole point: it is
 * atomic, so if the webhook and the ticket page both discover the same payment
 * at the same second, exactly one of them wins and the sale is counted once.
 * Returns the updated transaction, or null if somebody else got there first. */
async function markPaid(txn) {
  const claimed = await Transaction.findOneAndUpdate(
    { _id: txn._id, status: 'pending' },
    { $set: { status: 'completed', paidAt: new Date() } },
    { new: true }
  );
  if (!claimed) return null;
  await countSold(claimed);
  /* Delivery hangs off the atomic claim on purpose.
   *
   * Every route that can turn a ticket into a paid one - the webhook, /verify,
   * the ticket page reconciling on read, and the background sweep - comes
   * through here, and exactly one of them wins the claim. So this is the one
   * place in the codebase where "this ticket just became paid" is true exactly
   * once, which makes it the only correct place to send the buyer their
   * ticket. Putting the send in the callers instead would mean four copies and
   * a buyer receiving the same ticket four times.
   *
   * Not awaited: the buyer is watching a page load, and a slow WhatsApp call
   * must not hold up their QR code appearing. The result is recorded whichever
   * way it goes. */
  deliverTicket(claimed).catch(() => {});
  /* Same reasoning as the delivery above: this is the one moment in the whole
     codebase where "this ticket just became paid" is true exactly once, so it
     is the only correct place to pay the agent who brought the buyer.
     Not awaited - an agent commission must never hold up a QR code. */
  creditAgent(claimed).catch(() => {});
  return claimed;
}

/* ═══ PAY THE AGENT WHO BROUGHT THIS BUYER ══════════════════════════════════
   Jeffery, 3 Oct 2026: "I want the buyer to become that agent's referred
   customer for 12 months... when that customer purchases eligible Tike Lakay
   tickets, the assigned agent should receive the 3% commission from within
   Tike Lakay's 7.5% fee."

   The agent ledger lives in the MyPlopPlop service, in a different database,
   so this is an HTTP call across the two. It is the only one, it is locked to
   a shared key, and it fails soft in every direction: a commission that cannot
   be written must never cost somebody their ticket.

   🔑 AMOUNT IS THE TICKET PRICE, NOT WHAT THE BUYER PAID. The 7.5% is added on
   top of the price, and the 3% comes out of that 7.5%. Sending totalAmount
   (1,075 on a 1,000 ticket) would pay the agent 32.25 instead of 30.            */
const KOUTYE_API = process.env.KOUTYE_API_URL || 'https://myplopplop-api.onrender.com';

async function creditAgent(txn) {
  try {
    if (!txn) return;
    /* Dec 2026, Jeffery: "We will not use the Ajan model outside Haiti." A USD ticket (event abroad) pays no Ajan. */
    if (txn.currency === 'USD') return;
    const key = process.env.INTERNAL_SERVICE_KEY;
    if (!key) {
      console.warn('[TIKELAKAY] no INTERNAL_SERVICE_KEY - agent commission skipped for ' +
                   txn.referenceId);
      return;
    }
    const price = Number(txn.ticketPrice) || 0;
    const qty = Number(txn.qty) || 1;
    const subtotal = price * qty;
    if (subtotal <= 0) return;
    /* 6 Nov 2026, Jeffery: LajanMaker Academy's OWN training events, switched on by an administrator: the Ajan
       earns 30% of the training price, paid from LajanMaker's revenue - NOT from the 7.5% fee (engine platform
       'lajanmaker'). Every other event: the standard 1.5% from the fee. Decided HERE, once, at the confirmed
       payment, and written on the ticket (commissionPlan): switching the event later never re-prices a sale.
       It needs the event's Ajan sharing ON as well (LajanMaker pays it, so LajanMaker must be promoting through
       Ajan); otherwise the standard rule applies. USD (international) tickets always stay on the standard rule. */
    const evc = await Event.findById(txn.event).select('title trainingCommission koutyeEnabled').lean().catch(() => null);
    const training = !!(evc && evc.trainingCommission && evc.trainingCommission.enabled && evc.koutyeEnabled) && txn.currency !== 'USD';

    /* 6 Nov 2026 03:24, Jeffery: the 30% only for an Ajan holding an ACTIVE, VERIFIED LajanMaker badge (LMA-...),
       enforced HERE on the server: the engine is told which Ajan codes qualify and pays 30% only if the Ajan who
       would be credited is one of them. Otherwise the sale falls back to the standard Tikè Lakay rule (1.5% from the
       fee) - what any other event pays - and the ticket says why (commissionNote). */
    const certified = training ? await require('../utils/certifiedCodes').certifiedAjanCodes() : null;
    let notCertified = '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let out = null;
    try {
      const r = await fetch(KOUTYE_API + (training ? '/api/referrals/course-sale' : '/api/referrals/ticket-sale'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-key': key },
        body: JSON.stringify({
          koutyeCode: txn.koutyeCode || null,
          phone: txn.buyerPhone,
          name: txn.buyerName,
          email: txn.buyerEmail,
          amount: subtotal,
          /* The reference is what makes this safe to call twice: the engine
             refuses to pay the same agent twice for the same one. */
          transactionId: txn.referenceId,
          allowedCodes: certified || undefined,
          description: (training ? 'LajanMaker training 30% — ' + String(evc.title || '').trim() + ' — ' : 'Tike Lakay — ') + (txn.ticketName || 'tikè')
        }),
        signal: controller.signal
      });
      out = await r.json().catch(() => null);
    } finally {
      clearTimeout(timer);
    }

    let res = (out && out.result) || {};
    let plan = training ? 'training30' : 'ticket';
    if (training && res.reason === 'not_certified') {
      notCertified = res.koutyeCode || txn.koutyeCode || '';
      plan = 'ticket';
      const c2 = new AbortController();
      const t2 = setTimeout(() => c2.abort(), 10000);
      try {
        const r2 = await fetch(KOUTYE_API + '/api/referrals/ticket-sale', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-internal-key': key }, signal: c2.signal,
          body: JSON.stringify({ koutyeCode: txn.koutyeCode || null, phone: txn.buyerPhone, name: txn.buyerName, email: txn.buyerEmail,
            amount: subtotal, transactionId: txn.referenceId, description: 'Tike Lakay — ' + (txn.ticketName || 'tikè') })
        });
        const o2 = await r2.json().catch(() => null);
        res = (o2 && o2.result) || {};
      } finally { clearTimeout(t2); }
    }
    /* Written down either way. A commission that silently did not happen is
       exactly the failure this whole module exists to stop. */
    await Transaction.updateOne({ _id: txn._id }, {
      $set: {
        commissionResult: res.reason || 'unknown',
        commissionPlan: plan,
        commissionNote: notCertified ? 'not_certified ' + notCertified : '',
        commissionAmount: res.amount || 0,
        commissionAgent: res.koutyeCode || null,
        commissionCheckedAt: new Date()
      }
    }).catch(() => {});
    console.log('[TIKELAKAY] ' + txn.referenceId + ' plan=' + plan + (notCertified ? ' (30% refused: ' + notCertified + ' has no active badge)' : '') + ' agent=' + (res.koutyeCode || '-') +
                ' amount=' + (res.amount || 0) + ' reason=' + (res.reason || '-'));
  } catch (err) {
    console.error('[TIKELAKAY] creditAgent failed for ' +
                  (txn && txn.referenceId) + ':', err.message);
  }
}

/* Send the buyer their ticket, once, and write down what happened.
 *
 * Fails soft in every direction: a ticket that cannot be sent is still a valid
 * ticket, and the buyer can still find it with /my-tickets. What must not
 * happen is a failure nobody can see afterwards. */
async function deliverTicket(txn) {
  if (!txn || txn.deliveredAt) return;
  let event = null;
  try {
    event = await Event.findById(txn.event).select(EVENT_FIELDS).lean();
  } catch (e) { /* an event we cannot read still has a reference number */ }

  const result = await sendTicketLink(txn, event);
  const update = { $inc: { deliveryAttempts: 1 } };
  if (result.sent) {
    update.$set = { deliveredAt: new Date(), deliveryChannel: result.channel, deliveryError: '' };
  } else {
    update.$set = { deliveryError: String(result.reason || 'unknown').slice(0, 300) };
    console.log('ticket delivery: ' + txn.referenceId + ' not sent - ' + result.reason);
  }
  /* Guarded on deliveredAt so two racing sends cannot both claim delivery. */
  await Transaction.updateOne({ _id: txn._id, deliveredAt: { $exists: false } }, update);
}

/* THE BUG THIS EXISTS TO FIX.
 *
 * A ticket only ever became "completed" in one of two places: the webhook, or
 * the /verify route. The gateway is never told where to send a webhook, so it
 * never calls one; and nothing in the site ever called /verify. Both doors
 * existed and neither was ever opened. Every one of the four tickets ever
 * bought on Tike Lakay sat at "pending" for ever, including one for 3,150 HTG
 * in May - while the gateway, asked directly, said all along that the money
 * had arrived.
 *
 * So the ticket now asks on its own behalf, every time it is looked at, for as
 * long as it is unpaid. Pulling like this needs nothing from the gateway and
 * nothing from the buyer's browser coming back, which is what makes it
 * reliable on a Haitian phone that may lose the redirect entirely.
 *
 * Fails closed: if the gateway cannot be reached, or says anything other than
 * paid, the ticket is left exactly as it was. */
async function reconcile(txn) {
  if (!txn || txn.status !== 'pending') return txn;

  /* 🔑 TWO PROVIDERS, ONE CHOKE POINT. Wallets are SolutionIP, cards are
     Stripe, and this is the only place that decides which to ask - so the
     ticket page, the webhook, the QR route and the three-minute sweep all
     gain card support without any of them knowing Stripe exists. */
  let confirmed = false;
  if (txn.stripeSessionId) {
    const out = await stripe.confirmCheckout(txn.stripeSessionId, txn.totalAmount, txn.currency || 'HTG');
    if (!out.ok) {
      console.error('ticket reconcile: could not ask Stripe about ' +
        txn.referenceId + ' - leaving it pending. ' + out.error);
      return txn;
    }
    /* ⛔ PAID AT STRIPE IS NOT ENOUGH. The amount has to be the amount we
       asked for, or a session completed for a different figure would settle a
       1,075 ticket for whatever was actually charged. */
    if (out.stripe_paid && !out.amount_matches) {
      console.error('ticket reconcile: ' + txn.referenceId + ' was paid at Stripe for ' +
        out.amount_total + ' ' + out.currency + ' but we asked for ' + txn.totalAmount +
        ' HTG. NOT marking it paid.');
      return txn;
    }
    confirmed = out.paid;
    if (confirmed) {
      await Transaction.updateOne({ _id: txn._id }, { $set: {
        stripePaymentIntent: out.payment_intent || null,
        paidAmount: out.amount_total, paidCurrency: out.currency } }).catch(() => {});
    }
  } else {
    confirmed = (await paymentConfirmed(txn.referenceId, 'ticket reconcile', txn.totalAmount)).confirmed;
  }
  if (!confirmed) return txn;
  const paid = await markPaid(txn);
  if (paid) {
    console.log('ticket reconcile: ' + txn.referenceId + ' was paid at the gateway ' +
      'but still said pending here. Marked paid.');
  }
  return paid || (await Transaction.findById(txn._id));
}

router.post('/buy-ticket', async (req, res) => {
  let release = null;
  try {
    const { eventId, ticketName, qty, buyerName, buyerPhone, buyerEmail, paymentMethod } = req.body;
    /* 4 Nov 2026: the Ajan's code from his own link (?ref=CODE). The share button used to put the literal word
       "koutye" there, so nothing that is not shaped like a real code is kept. The engine decides if it is real. */
    const kc = String(req.body.koutyeCode || '').trim().toUpperCase().replace(/\s+/g, '');
    const koutyeCode = /^[A-Z0-9][A-Z0-9-]{2,31}$/.test(kc) && kc !== 'KOUTYE' ? kc : undefined;
    if (!eventId || !ticketName || !paymentMethod) {
      return res.status(400).json({ error: 'Missing required fields: eventId, ticketName, paymentMethod' });
    }

    const event = await Event.findById(eventId);
    if (!event) return res.status(404).json({ error: 'Event not found' });

    const ticket = event.tickets.find(t => t.name === ticketName);
    if (!ticket) return res.status(404).json({ error: 'Ticket type not found' });

    /* 24 Nov 2026 (launch audit item 3 + Jeffery's appointment book): a cancelled event, an event that is over, and
       - on an appointment page - a time slot that has already passed today could all still be paid for. */
    const closed = salesClosed(event, ticketName);
    if (closed) return res.status(400).json({ error: closed.msg, closed: closed.why });

    /* 16 Oct 2026: a whole number from 1 to 20. "-50" used to reopen 50 places
       on a capped free event, and 1e9 multiplied an agent's commission. */
    const quantity = (qty == null || qty === '') ? 1 : Number(qty);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      return res.status(400).json({ error: 'Choose between 1 and 20 tickets.' });
    }
    /* One buyer at a time from here until their checkout is recorded. */
    if (ticket.qty > 0) {
      release = await lockTickets(event._id);
      if (!release) {
        return res.status(503).json({ error: 'Anpil moun ap achte an menm tan. Eseye ankò nan kèk segonn. / Too many people buying at once - try again in a few seconds.' });
      }
      const fresh = await Event.findById(eventId);
      const t = fresh && fresh.tickets.find(x => x.name === ticketName);
      if (!t) return res.status(404).json({ error: 'Ticket type not found' });
      const held = await seatsHeld(event._id, ticketName);
      const left = Math.max(0, t.qty - t.sold - held);
      if (quantity > left) {
        return res.status(400).json({
          error: left > 0 ? 'Only ' + left + ' ticket(s) left.' : 'Not enough tickets available',
          left, sold_out: left === 0 });
      }
    }

    /* Dec 2026 (Tikè Lakay USA, built 5 Nov): an event OUTSIDE Haiti is sold in USD, by card only
       (Event.applyMarket). Same 7.5% buyer fee, to the cent. International SALES stay closed until Jeffery
       approves (TL_INTL_SALES=on opens them); free tickets are not a sale and stay open. */
    const USD = event.currency === 'USD' || (event.country && event.country !== 'HT');
    const cents = (n) => Math.round(n * 100) / 100;
    const subtotal = USD ? cents(ticket.price * quantity) : ticket.price * quantity;
    const fee = USD ? cents(subtotal * PLATFORM_FEE_PCT) : Math.round(subtotal * PLATFORM_FEE_PCT);
    const total = USD ? cents(subtotal + fee) : subtotal + fee;
    if (USD && total > 0) {
      if (!(await require('../utils/intlSales').intlSalesOn())) {
        if (release) { await release(); release = null; }
        return res.status(403).json({ error: 'intl_sales_off', message: 'Lavant tikè pou evènman andeyò Ayiti poko louvri. / Ticket sales for events outside Haiti are not open yet.' });
      }
      if (paymentMethod !== 'card') {
        if (release) { await release(); release = null; }
        return res.status(400).json({ error: 'card_only', message: 'Evènman sa a andeyò Ayiti: kat sèlman. / This event is outside Haiti: card only.' });
      }
    }

    if (total === 0) {
      const refId = genRef();
      const txn = new Transaction({
        event: eventId, ticketName, ticketPrice: ticket.price,
        qty: quantity, totalAmount: 0, platformFee: 0, currency: USD ? 'USD' : 'HTG',
        referenceId: refId, paymentMethod: 'free',
        status: 'completed', buyerName, buyerPhone, buyerEmail,
        phoneKey: phoneKey(buyerPhone),
        paidAt: new Date(), koutyeCode
      });
      await txn.save();
      await countSold(txn);
      /* A free ticket never passes through markPaid - it is born completed -
         so it needs its own send, or the free workshops would be the one case
         where nobody receives anything. */
      deliverTicket(txn).catch(() => {});
      notifyAdmin('ticket', {
        name: buyerName, phone: buyerPhone, event: event.title,
        ticket: ticketName, qty: quantity, ref: refId
      }).catch(() => {});
      return res.json({ success: true, free: true, referenceId: refId, ticketName, qty: quantity });
    }

    /* Jeffery 4 Nov: "ALL SALES FINAL — NO REFUNDS ... Customers must acknowledge the policy before payment."
       A paid ticket is not started without the ticked box (free tickets are not a sale). */
    if (req.body.finalSaleAccepted !== true) {
      if (release) { await release(); release = null; }
      return res.status(400).json({ error: 'final_sale_required' });
    }
    const refId = genRef();
    const txn = new Transaction({
      event: eventId, ticketName, ticketPrice: ticket.price,
      qty: quantity, totalAmount: total, platformFee: fee, currency: USD ? 'USD' : 'HTG',
      referenceId: refId, paymentMethod,
      buyerName, buyerPhone, buyerEmail, koutyeCode,
      phoneKey: phoneKey(buyerPhone),
      finalSaleAcceptedAt: new Date(), finalSaleVersion: String(req.body.finalSaleVersion || 'v1').slice(0, 20)
    });
    await txn.save();
    /* The pending checkout now holds its seats - the next buyer can be checked. */
    if (release) { await release(); release = null; }

    const returnUrl = `${TL_BASE}/ticket.html?ref=${refId}`;

    /* ═══ CARD → STRIPE. WALLET → SOLUTIONIP. ═══════════════════════════════
       Jeffery, 4 Oct: "MonCash + NatCash = SolutionIP. Credit/Debit Cards =
       Stripe. Please keep those two payment flows separate."
       The two never meet: a card never touches the gateway, and the gateway is
       never asked about a card. That separation is what the old MyPlopPlop
       checkout got wrong - it sent people to Stripe and then asked SolutionIP
       whether they had paid. */
    if (paymentMethod === 'card') {
      if (!stripe.configured()) {
        await Transaction.deleteOne({ _id: txn._id }).catch(() => {});
        return res.status(503).json({ error: 'Kat kredi pa disponib pou kounye a.' });
      }
      const sess = await stripe.createCheckout({
        amount: total, currency: USD ? 'USD' : 'HTG',
        label: `${event.title} — ${ticketName}${quantity > 1 ? ' x' + quantity : ''}`,
        reference: refId,
        successUrl: returnUrl,
        cancelUrl: `${TL_BASE}/event.html?id=${eventId}`,
        email: buyerEmail || undefined,
        metadata: { event: String(eventId), ticket: ticketName, qty: String(quantity) },
        expiresInSec: CARD_EXPIRY_SEC
      });
      if (!sess.ok) {
        console.error('Stripe checkout failed for ' + refId + ': ' + sess.error);
        await Transaction.deleteOne({ _id: txn._id }).catch(() => {});
        return res.status(502).json({ error: 'Nou pa ka louvri paj peman an. Eseye ankò.' });
      }
      txn.stripeSessionId = sess.id;
      txn.paymentUrl = sess.url;
      await txn.save();
      notifyAdmin('ticket', {
        name: buyerName, phone: buyerPhone, event: event.title,
        ticket: ticketName, qty: quantity, ref: refId
      }).catch(() => {});
      return res.json({
        success: true, referenceId: refId, paymentUrl: sess.url,
        amount: total, provider: 'stripe'
      });
    }

    const sipRes = await fetch(SIP_URL + '/api/paiement-marchand', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: SIP_CLIENT,
        refference_id: refId,
        montant: total,
        payment_method: paymentMethod,
        return_url: returnUrl
      })
    });
    const sipData = await sipRes.json();

    if (sipData.status && sipData.url) {
      txn.sipTransactionId = sipData.transaction_id || '';
      txn.paymentUrl = sipData.url;
      await txn.save();
      return res.json({
        success: true, referenceId: refId,
        paymentUrl: sipData.url,
        sipTransactionId: sipData.transaction_id,
        amount: total, fee, subtotal
      });
    }

    txn.status = 'failed';
    await txn.save();
    res.status(502).json({ error: 'Payment gateway error', details: sipData });
  } catch (err) {
    console.error('Buy ticket error:', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    if (release) await release();
  }
});

router.get('/verify', async (req, res) => {
  try {
    const { orderId, referenceId } = req.query;
    const ref = orderId || referenceId;
    if (!ref) return res.status(400).json({ error: 'Missing orderId or referenceId' });

    const txn = await Transaction.findOne({ referenceId: ref });
    if (!txn) return res.status(404).json({ error: 'Transaction not found' });

    if (txn.status === 'completed') {
      return res.json({ success: true, status: 'completed', transaction: txn });
    }

    /* ⛔ A card payment is not SolutionIP's to confirm. Without this a Stripe
       transaction could be marked paid by a gateway that never saw it - which
       is exactly the bug the old MyPlopPlop checkout had. */
    if (txn && txn.stripeSessionId) {
      return res.status(400).json({ error: 'This is a card payment. It is confirmed with Stripe.' });
    }
    const sipData = await askGateway(ref);

    if (isConfirmed(sipData, txn.totalAmount)) {
      await markPaid(txn);
      const fresh = await Transaction.findById(txn._id);
      txn.paidAt = fresh.paidAt;

      return res.json({
        success: true, status: 'completed',
        payment: {
          amount: txn.totalAmount, method: txn.paymentMethod,
          date: txn.paidAt, ticketName: txn.ticketName, qty: txn.qty
        }
      });
    }

    res.json({ success: false, status: txn.status, sipStatus: sipData });
  } catch (err) {
    console.error('Verify error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.post('/webhook/moncash', handleWebhook);
router.post('/webhook/natcash', handleWebhook);
router.post('/webhook/card', handleWebhook);

// This used to read "status" straight out of the POST body: anybody could
// POST {reference_id, status:"completed"} with no credential and walk out with
// a paid ticket. The reference is printed on the buyer's own ticket page
// (ticket.html?ref=...), so it was never a secret. The body is now only a
// nudge to go and ask the gateway; the gateway decides.
async function handleWebhook(req, res) {
  try {
    const ref = req.body.reference_id || req.body.refference_id || req.body.orderId;
    if (!ref) return res.status(400).json({ error: 'Missing reference' });

    const txn = await Transaction.findOne({ referenceId: ref });
    if (!txn) {
      /* 29 Oct 2026: AI flyer orders share the gateway and its webhook. The
         nudge only makes the flyer code ASK the gateway, exactly like a ticket. */
      if (/^FL-/.test(String(ref))) {
        const fo = await require('../utils/flyerOrders').nudge(String(ref));
        if (fo) return res.json({ received: true, paid: fo.status !== 'pending', kind: 'flyer' });
      }
      return res.status(404).json({ error: 'Transaction not found' });
    }
    if (txn.status === 'completed') return res.json({ received: true, alreadyPaid: true });

    /* ⛔ A card payment belongs to Stripe. SolutionIP has never seen it, so
       asking the gateway would always answer "no" - but routing it through
       reconcile() instead means a webhook arriving for a card transaction
       still settles correctly rather than silently doing nothing. */
    if (txn.stripeSessionId) {
      const after = await reconcile(txn);
      return res.json({ received: true, paid: !!(after && after.status === 'completed'),
                        provider: 'stripe' });
    }

    const { confirmed } = await paymentConfirmed(ref, 'ticket webhook', txn.totalAmount);
    if (!confirmed) {
      // A real gateway retry must not get a 500, but nothing is issued.
      console.error('ticket webhook: ' + ref + ' was announced as paid but the ' +
        'gateway does not confirm it. Ticket left at "' + txn.status + '".');
      return res.json({ received: true, paid: false });
    }

    await markPaid(txn);
    res.json({ received: true, paid: true });
  } catch (err) {
    console.error('Webhook error:', err.message);
    res.status(500).json({ error: err.message });
  }
}

const EVENT_FIELDS = 'title date startTime endTime location typeEmoji typeLabel gradient status country currency city';

/* "It only asks for my phone number."
 *
 * That sentence was a complaint, but it is also the answer. The checkout asks
 * for a phone number and nothing else, so the phone number is the only handle
 * a buyer has on their own purchase. This turns it into one.
 *
 * Reconciles what it finds, which means a buyer who never came back from
 * MonCash gets their ticket confirmed by the act of looking for it.
 *
 * ⚠️ Judgement call, stated plainly rather than buried: this is not
 * authentication. Anybody who types a number that bought a ticket sees that
 * ticket. The alternatives were an account system on a platform whose buyers
 * have no email, or leaving people with no way at all to recover a ticket they
 * paid for - which is the situation that produced the complaint. What limits
 * the damage is elsewhere and already built: a ticket can only be used once at
 * the door, and a second scan is visible rather than silent.
 *
 * Rate limited so the whole ticket list cannot be walked by trying numbers.
 */
const lookupHits = new Map();
const LOOKUP_MAX = 12;
const LOOKUP_WINDOW_MS = 10 * 60 * 1000;

/* Only EMPTY lookups count against the limit.
 *
 * Counting every lookup was the obvious version and it is wrong in the place
 * that matters: at the door of a workshop, thirty people on one venue wifi all
 * look up their own ticket from the same public address, and the twelfth one
 * is told to come back in ten minutes. That is a queue in the street caused by
 * a security control that is not protecting anything - each of those thirty
 * asked about a number they own and got their own ticket.
 *
 * Somebody walking the ticket list, on the other hand, is guessing, and a
 * guess that misses returns nothing. So the miss is what gets counted. The
 * legitimate buyer is never rate limited; the person trying numbers is stopped
 * after twelve wrong ones.
 */
function lookupMisses(ip) {
  const now = Date.now();
  const hits = (lookupHits.get(ip) || []).filter(t => now - t < LOOKUP_WINDOW_MS);
  lookupHits.set(ip, hits);
  return hits.length;
}

function recordMiss(ip) {
  const now = Date.now();
  const hits = (lookupHits.get(ip) || []).filter(t => now - t < LOOKUP_WINDOW_MS);
  hits.push(now);
  lookupHits.set(ip, hits);
  /* Unbounded growth is a slow leak on a long-running process. */
  if (lookupHits.size > 5000) {
    for (const [k, v] of lookupHits) {
      if (!v.length || now - v[v.length - 1] > LOOKUP_WINDOW_MS) lookupHits.delete(k);
    }
  }
}

router.get('/my-tickets', async (req, res) => {
  try {
    const key = phoneKey(req.query.phone);
    if (!key || key.length < 8) {
      return res.status(400).json({ error: 'A full phone number is required', tickets: [] });
    }
    const ip = require('../utils/clientIp')(req);
    if (lookupMisses(ip) >= LOOKUP_MAX) {
      return res.status(429).json({ error: 'Too many lookups. Try again in a few minutes.', tickets: [] });
    }

    /* phoneKey is only written from today onwards, so match on it OR on the
       raw number as it was typed. Without the second half every ticket bought
       before this deploy would be invisible to its own buyer - including the
       one that started all this. */
    const raw = String(req.query.phone || '').trim();
    const found = await Transaction.find({
      $or: [{ phoneKey: key }, { buyerPhone: raw }, { buyerPhone: key }]
    }).sort({ createdAt: -1 }).limit(40);

    const tickets = [];
    for (const txn of found) {
      const current = (await reconcile(txn)) || txn;
      /* Backfill as we go: the next lookup for this person is a single
         indexed hit instead of three. */
      if (!current.phoneKey) {
        await Transaction.updateOne({ _id: current._id }, { $set: { phoneKey: key } }).catch(() => {});
      }
      const event = await Event.findById(current.event).select(EVENT_FIELDS).lean();
      tickets.push({
        referenceId: current.referenceId,
        status: current.status,
        ticketName: current.ticketName,
        qty: current.qty,
        totalAmount: current.totalAmount,
        currency: current.currency || 'HTG',
        buyerName: current.buyerName || '',
        paidAt: current.paidAt || null,
        used: !!current.usedAt,
        createdAt: current.createdAt,
        event: event || null
      });
    }
    if (!tickets.length) recordMiss(ip);
    res.json({ count: tickets.length, tickets });
  } catch (err) {
    res.status(500).json({ error: err.message, tickets: [] });
  }
});

/* Send a paid ticket to its buyer again, on request. Used by the button on the
   ticket page, and by him from the console when somebody says it never came. */
router.post('/ticket/:referenceId/resend', async (req, res) => {
  try {
    const txn = await Transaction.findOne({ referenceId: req.params.referenceId });
    if (!txn) return res.status(404).json({ error: 'Ticket not found' });
    if (txn.status !== 'completed') {
      return res.status(400).json({ error: 'This ticket is not paid yet', status: txn.status });
    }
    const event = await Event.findById(txn.event).select(EVENT_FIELDS).lean();
    const result = await sendTicketLink(txn, event);
    await Transaction.updateOne({ _id: txn._id }, result.sent
      ? { $set: { deliveredAt: new Date(), deliveryChannel: result.channel, deliveryError: '' }, $inc: { deliveryAttempts: 1 } }
      : { $set: { deliveryError: String(result.reason || '').slice(0, 300) }, $inc: { deliveryAttempts: 1 } });
    /* Honest either way. A button that always says "sent!" is how a ticket
       goes undelivered without anybody noticing. */
    res.json({ sent: result.sent, reason: result.reason || null, channel: result.channel });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/ticket/:referenceId', async (req, res) => {
  try {
    let txn = await Transaction.findOne({ referenceId: req.params.referenceId });
    if (!txn) return res.status(404).json({ error: 'Ticket not found' });
    await reconcile(txn);
    txn = await Transaction.findOne({ referenceId: req.params.referenceId })
      .populate('event', EVENT_FIELDS);
    res.json(txn);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const QRCode = require('qrcode');

/* Where the QR code points.
 *
 * It used to be the raw API call that marks a payment verified. Two things
 * wrong with that: pointing a phone camera at a ticket showed the doorman a
 * screenful of computer text with no verdict in it, and the act of looking at
 * a ticket was also the act of confirming its payment. A ticket is now read at
 * a page written for the person on the door. */
/* 29 Oct 2026: the QR carries a SECRET (qrToken), not the ticket number -
   see utils/ticketActivation.js and the Transaction model. */
const TL_PUBLIC_BASE = TL_BASE;
const activation = require('../utils/ticketActivation');
/* From this date on a ticket gets in ONLY with the secret QR, never with its
   printed number. Every Tikè Lakay event before the secret QR existed is
   already over (last one 25 Oct 2026), so it applies to every ticket; a
   ticket bought earlier for a later event simply shows its new QR on its own
   page, like any other. Env-overridable only as an emergency door. */
const QR_TOKEN_FROM = new Date(process.env.TL_QR_TOKEN_FROM || '2026-01-01T00:00:00Z');
function checkUrl(token) {
  return TL_PUBLIC_BASE + '/check.html?t=' + encodeURIComponent(token);
}

/* The QR, ONLY once the ticket is active. Before that the answer holds no code
   at all - what the ticket page blurs is a decoy drawn on the phone, so there
   is nothing behind the blur to recover. */
router.get('/ticket/:referenceId/qr', async (req, res) => {
  try {
    let txn = await Transaction.findOne({ referenceId: req.params.referenceId });
    if (!txn) return res.status(404).json({ error: 'Ticket not found' });
    txn = (await reconcile(txn)) || txn;
    const event = await Event.findById(txn.event).select(EVENT_FIELDS).lean();
    const at = activation.activationAt(event);
    const base = { referenceId: txn.referenceId, status: txn.status, activatesAt: at, serverNow: new Date() };
    if (txn.status !== 'completed') return res.json(Object.assign(base, { active: false, qr: null }));
    if (event && event.status === 'cancelled') return res.json(Object.assign(base, { active: false, qr: null, cancelled: true }));
    if (!activation.isActive(event)) return res.json(Object.assign(base, { active: false, qr: null }));
    const QR_OPT = { width: 300, margin: 2, color: { dark: '#0A0E1A', light: '#FFFFFF' } };
    const rnd = () => require('crypto').randomBytes(16).toString('hex');
    let withTok = await Transaction.findById(txn._id).select('+qrToken +passes');
    /* 4 Nov 2026: one QR per attendee. A group (qty > 1) that never received the old single group QR gets one pass
       per person - made once: whoever writes it first wins, everyone else reads the same ones. */
    if ((txn.qty || 1) > 1 && !withTok.qrToken) {
      const n = Math.min(Number(txn.qty) || 1, 50);
      await Transaction.updateOne({ _id: txn._id, passes: { $exists: false }, qrToken: { $exists: false } },
        { $set: { passes: Array.from({ length: n }, (_, i) => ({ n: i + 1, token: rnd(), useCount: 0 })) } });
      withTok = await Transaction.findById(txn._id).select('+qrToken +passes');
    }
    if (withTok.passes && withTok.passes.length) {
      const passes = await Promise.all(withTok.passes.map(async (p) => ({ n: p.n, used: !!p.usedAt, qr: await QRCode.toDataURL(checkUrl(p.token), QR_OPT) })));
      return res.json(Object.assign(base, { active: true, qr: passes[0].qr, passes, of: passes.length }));
    }
    // a single ticket (or an old group QR): one token, made once
    await Transaction.updateOne({ _id: txn._id, qrToken: { $exists: false } }, { $set: { qrToken: rnd() } });
    withTok = await Transaction.findById(txn._id).select('+qrToken');
    const qrDataUrl = await QRCode.toDataURL(checkUrl(withTok.qrToken), QR_OPT);
    res.json(Object.assign(base, { active: true, qr: qrDataUrl }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* The verdict the door sees, one of four (his words): VALID, ALREADY USED,
   NOT YET ACTIVE, INVALID. `reason` says why for the last two. */
function verdict(txn, event, now, pass) {
  if (!txn) return { state: 'invalid', reason: 'not_found' };
  if (txn.status !== 'completed') return { state: 'invalid', reason: txn.status || 'not_paid' };
  if (event && event.status === 'cancelled') return { state: 'invalid', reason: 'event_cancelled' };
  if (!activation.isActive(event, now)) return { state: 'not_active', reason: 'not_active', activatesAt: activation.activationAt(event) };
  if (pass ? pass.usedAt : txn.usedAt) return { state: 'used', reason: 'used' };
  return { state: 'valid', reason: 'ok' };
}

function checkPayload(txn, event, pass) {
  if (pass) return Object.assign(checkPayload(txn, event), { used: !!pass.usedAt, usedAt: pass.usedAt || null, usedBy: pass.usedBy || '',
    useCount: pass.useCount || 0, pass: { n: pass.n, of: (txn.passes && txn.passes.length) || txn.qty } });
  return {
    valid: txn.status === 'completed',
    reason: txn.status === 'completed' ? 'ok' : txn.status,
    referenceId: txn.referenceId,
    buyerName: txn.buyerName || '',
    ticketName: txn.ticketName,
    qty: txn.qty,
    totalAmount: txn.totalAmount,
    currency: txn.currency || 'HTG',
    paidAt: txn.paidAt || null,
    used: !!txn.usedAt,
    usedAt: txn.usedAt || null,
    usedBy: txn.usedBy || '',
    useCount: txn.useCount || 0,
    event: event || null
  };
}

/* What the door sees. Read only on purpose: anybody can hold up a phone, so
 * nothing here may change a ticket's state, and it must never invent a pass -
 * a ticket that cannot be confirmed reads "not paid", not "ok". */
router.get('/check/:referenceId', async (req, res) => {
  try {
    let txn = await Transaction.findOne({ referenceId: req.params.referenceId });
    if (!txn) return res.status(404).json({ valid: false, reason: 'not_found', state: 'invalid' });
    txn = (await reconcile(txn)) || txn;
    const event = await Event.findById(txn.event).select(EVENT_FIELDS).lean();
    /* The ticket NUMBER is printed in plain text, so for a ticket bought since
       the secret QR existed it proves nothing: only the QR's secret does. */
    if (txn.createdAt >= QR_TOKEN_FROM) {
      return res.json(Object.assign(checkPayload(txn, event), { valid: false, state: 'invalid', reason: 'need_qr' }));
    }
    res.json(Object.assign(checkPayload(txn, event), verdict(txn, event)));
  } catch (err) {
    res.status(500).json({ valid: false, reason: 'error', error: err.message });
  }
});

/* ---------------------------------------------------------------------------
   Marking a ticket used.

   Reading a ticket and spending it are two different acts and only the second
   one needs a credential, which is why they are two routes. Anybody may hold up
   a phone at the door and see whether a ticket is paid; only somebody holding
   the event's door code may burn it.

   The code is per event. The console code opens escrow releases, refunds and
   driver approval - handing that to whoever is standing at the gate would mean
   the gate can pay sellers out. A door code unlocks one event and nothing else,
   so it can be read out over the phone to a helper and forgotten afterwards.
   The console code is accepted too, because the organiser is often the person
   on the door and should not need a second secret to get in.
   --------------------------------------------------------------------------- */
const { pinIsValid } = require('../utils/consolePin');

// No O/0/I/1: this gets read aloud down a bad phone line and typed on a phone.
const DOOR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeDoorCode() {
  const bytes = require('crypto').randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += DOOR_ALPHABET[bytes[i] % DOOR_ALPHABET.length];
  return out;
}
function normCode(s) {
  return String(s || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/* Who is allowed to burn this particular ticket. Returns '' for nobody. */
async function doorAuth(req, event) {
  const supplied = normCode(req.headers['x-door-code'] || (req.body && req.body.code) || req.query.code);
  if (!supplied) return '';
  if (event && event.doorCode && normCode(event.doorCode) === supplied) return 'door';
  // Checked second because it is 100k PBKDF2 rounds; a door code miss should
  // not pay for that on every scan.
  if (await pinIsValid(supplied)) return 'console';
  return '';
}

/* The organiser fetches (or creates) the door code for one event. Behind the
 * console code, because this is the thing that lets somebody in. */
router.get('/door-code/:eventId', require('../utils/consolePin').requirePin, async (req, res) => {
  try {
    const event = await Event.findById(req.params.eventId).select('title doorCode');
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!event.doorCode) {
      event.doorCode = makeDoorCode();
      await event.save();
    }
    res.json({ eventId: event._id, title: event.title, doorCode: event.doorCode });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/admin/ticket/:referenceId', require('../utils/consolePin').requirePin, async (req, res) => {
  try {
    const t = await Transaction.findOne({ referenceId: String(req.params.referenceId).trim().toUpperCase() }).lean();
    if (!t) return res.status(404).json({ error: 'ticket_not_found' });
    const ev = await Event.findById(t.event).select('title date').lean();
    res.set('Cache-Control', 'no-store');
    res.json({ ticket: adminTicketView(t, ev) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
router.post('/admin/ticket/:referenceId/refund', require('../utils/consolePin').requirePin, async (req, res) => {
  try {
    const b = req.body || {};
    const by = String(b.by || '').trim().slice(0, 60), reference = String(b.reference || '').trim().slice(0, 120);
    if (!by) return res.status(400).json({ error: 'name_required' });
    if (!reference) return res.status(400).json({ error: 'reference_required' });
    const refId = String(req.params.referenceId).trim().toUpperCase();
    const t = await Transaction.findOneAndUpdate({ referenceId: refId, status: 'completed' },
      { $set: { status: 'refunded', refundedAt: new Date(), refundRef: reference, refundBy: 'console:' + by, refundNote: String(b.note || '').slice(0, 300) } },
      { new: true });
    if (!t) {
      const x = await Transaction.findOne({ referenceId: refId }).lean();
      if (!x) return res.status(404).json({ error: 'ticket_not_found' });
      return res.status(409).json({ error: x.status === 'refunded' ? 'already_refunded' : 'not_paid' });
    }
    await Event.updateOne({ _id: t.event, 'tickets.name': t.ticketName, 'tickets.sold': { $gte: t.qty || 1 } },
      { $inc: { 'tickets.$.sold': -(t.qty || 1) } }).catch(() => {});
    const rev = await reverseAgent(t, 'Tike Lakay ticket refunded (ref ' + reference + ')');
    await Transaction.updateOne({ _id: t._id }, { $set: { commissionReversal: Object.assign({ at: new Date() }, rev) } }).catch(() => {});
    console.log('[TIKELAKAY] refund ' + t.referenceId + ' by=console:' + by + ' ref=' + reference + ' reversed=' + (rev.reversed || 0) +
                ' alreadyPaid=' + ((rev.alreadyPaid || []).length) + (rev.reason ? ' reason=' + rev.reason : ''));
    const fresh = await Transaction.findById(t._id).lean();
    const ev = await Event.findById(t.event).select('title date').lean();
    res.json({ success: true, ticket: adminTicketView(fresh, ev), reversal: rev });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* One event's paid tickets with their Ajan commission (console code): who bought, when the payment was CONFIRMED,
   the rule (30% training / 1.5%), the Ajan, the amount, and the payout status the Ajan engine holds for it
   (pending = owed to the Ajan, paid, reversed = cancelled by a refund). Read-only. */
router.get('/admin/event/:eventId/ajan-sales', require('../utils/consolePin').requirePin, async (req, res) => {
  try {
    const ev = await Event.findById(req.params.eventId).select('title date startTime organizer koutyeEnabled trainingCommission').lean();
    if (!ev) return res.status(404).json({ error: 'not_found' });
    const rows = await Transaction.find({ event: ev._id, status: { $in: ['completed', 'refunded'] }, totalAmount: { $gt: 0 } })
      .select('referenceId status buyerName buyerPhone ticketName qty ticketPrice totalAmount paymentMethod paidAt commissionPlan commissionNote commissionResult commissionAmount commissionAgent refundedAt refundRef')
      .sort({ paidAt: -1 }).limit(500).lean();
    let st = {}, engineOk = false;
    const key = process.env.INTERNAL_SERVICE_KEY;
    if (key && rows.length) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const r = await fetch(KOUTYE_API + '/api/internal/commission-status', { method: 'POST', signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'x-internal-key': key }, body: JSON.stringify({ transactionIds: rows.map((t) => t.referenceId) }) });
        const d = await r.json().catch(() => null);
        if (r.ok && d && Array.isArray(d.commissions)) { engineOk = true; d.commissions.forEach((c) => { st[c.transactionId] = c; }); }
      } catch (e) {} finally { clearTimeout(timer); }
    } else if (!rows.length) engineOk = true;
    const sum = { tickets: 0, revenue: 0, ajanOwed: 0, ajanPaid: 0, ajanReversed: 0, ajan30: 0 };
    const sales = rows.map((t) => {
      const c = st[t.referenceId] || null, q = Number(t.qty) || 1, amt = (Number(t.ticketPrice) || 0) * q;
      if (t.status === 'completed') { sum.tickets += q; sum.revenue += amt; }
      if (c) {
        if (c.status === 'paid') sum.ajanPaid += c.amount; else if (c.status === 'reversed') sum.ajanReversed += c.amount; else if (!['rejected', 'expired'].includes(c.status)) sum.ajanOwed += c.amount;
        if (c.platform === 'lajanmaker' && c.status !== 'reversed' && c.status !== 'rejected') sum.ajan30 += c.amount;
      }
      return { ref: t.referenceId, status: t.status, buyer: t.buyerName || '', phone: t.buyerPhone || '', ticket: t.ticketName, qty: q, amount: amt,
        paid: t.totalAmount, method: t.paymentMethod, paidAt: t.paidAt || null, refundedAt: t.refundedAt || null, refundRef: t.refundRef || '',
        plan: t.commissionPlan || '', note: t.commissionNote || '', agent: (c && c.koutyeCode) || t.commissionAgent || '', commission: c ? c.amount : (t.commissionAmount || 0),
        result: t.commissionResult || '', payout: c ? c.status : (engineOk ? 'none' : 'unknown'), payoutAt: c ? c.paidAt : null };
    });
    Object.keys(sum).forEach((k) => { sum[k] = Math.round(sum[k] * 100) / 100; });
    res.set('Cache-Control', 'no-store');
    res.json({ event: { _id: ev._id, title: ev.title, date: ev.date, organizer: ev.organizer, koutyeEnabled: !!ev.koutyeEnabled,
      training30: !!(ev.trainingCommission && ev.trainingCommission.enabled) }, engine: engineOk, totals: sum,
      organizerPayout: Math.round((sum.revenue - sum.ajan30) * 100) / 100, sales });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/check/:referenceId/use', async (req, res) => {
  try {
    let txn = await Transaction.findOne({ referenceId: req.params.referenceId });
    if (!txn) return res.status(404).json({ valid: false, reason: 'not_found' });

    const event = await Event.findById(txn.event).select(EVENT_FIELDS + ' doorCode');
    const who = await doorAuth(req, event);
    if (!who) return res.status(403).json({ valid: false, reason: 'bad_code' });

    // An unpaid ticket is never burned. Otherwise a second scan of it would
    // read "already used", which at a gate is indistinguishable from "it was
    // fine and somebody else came in on it".
    txn = (await reconcile(txn)) || txn;
    const eventOut = event ? {
      title: event.title, date: event.date, startTime: event.startTime,
      endTime: event.endTime, location: event.location, typeEmoji: event.typeEmoji,
      typeLabel: event.typeLabel, gradient: event.gradient
    } : null;
    if (txn.status !== 'completed') return res.json(Object.assign(checkPayload(txn, eventOut), verdict(txn, event)));
    if (txn.createdAt >= QR_TOKEN_FROM) {
      return res.json(Object.assign(checkPayload(txn, eventOut), { valid: false, state: 'invalid', reason: 'need_qr' }));
    }
    const v0 = verdict(txn, event);
    if (v0.state === 'invalid' || v0.state === 'not_active') return res.json(Object.assign(checkPayload(txn, eventOut), v0, { valid: false }));

    // Shown on the ticket card at the gate, so it is a word he can read, not
    // the internal name of the credential that was used.
    const label = String((req.body && req.body.door) || '').slice(0, 40) ||
      (who === 'console' ? 'Konsòl' : 'Pòt');

    // Whoever wins this update is the entry. Two phones scanning the same
    // ticket in the same second cannot both be the first one.
    const claimed = await Transaction.findOneAndUpdate(
      { _id: txn._id, status: 'completed', usedAt: null },
      { $set: { usedAt: new Date(), usedBy: label }, $inc: { useCount: 1 } },
      { new: true }
    );
    if (claimed) {
      return res.json(Object.assign(checkPayload(claimed, eventOut), { firstUse: true, secondsAgo: 0, state: 'valid' }));
    }

    // Already used. Count the attempt, and say how long ago and by whom, because
    // "the doorman refreshed the page" and "this is the second person holding
    // the same photo" look identical without a clock.
    const again = await Transaction.findOneAndUpdate(
      { _id: txn._id }, { $inc: { useCount: 1 } }, { new: true }
    );
    const cur = again || txn;
    const secondsAgo = cur.usedAt ? Math.max(0, Math.round((Date.now() - new Date(cur.usedAt).getTime()) / 1000)) : null;
    res.json(Object.assign(checkPayload(cur, eventOut), { firstUse: false, secondsAgo, state: 'used' }));
  } catch (err) {
    res.status(500).json({ valid: false, reason: 'error', error: err.message });
  }
});

/* ═══ THE SECRET QR (29 Oct 2026) ═════════════════════════════════════════
   GET  /api/payments/qr/:token        what the door sees, read only
   POST /api/payments/qr/:token/use    admit (door code or console code)
   Both refuse before activation, whatever the token. A token is 32 random
   hex characters: it cannot be guessed, and an unknown one is INVALID. */
async function byToken(token) {
  if (!/^[a-f0-9]{32}$/.test(String(token || ''))) return null;
  const t = await Transaction.findOne({ qrToken: token });
  if (t) return t;
  /* one attendee's pass inside a group purchase */
  const g = await Transaction.findOne({ 'passes.token': token }).select('+passes');
  if (g) g._pass = (g.passes || []).find((p) => p.token === token) || null;
  return g;
}
function eventOutOf(event) {
  return event ? { title: event.title, date: event.date, startTime: event.startTime, endTime: event.endTime,
    location: event.location, typeEmoji: event.typeEmoji, typeLabel: event.typeLabel, gradient: event.gradient } : null;
}
router.get('/qr/:token', async (req, res) => {
  try {
    let txn = await byToken(req.params.token);
    if (!txn) return res.status(404).json({ valid: false, state: 'invalid', reason: 'not_found' });
    const pass = txn._pass || null;
    txn = (await reconcile(txn)) || txn;
    if (pass && !txn.passes) txn.passes = [pass];
    const event = await Event.findById(txn.event).select(EVENT_FIELDS).lean();
    const v = verdict(txn, event, undefined, pass);
    res.json(Object.assign(checkPayload(txn, eventOutOf(event), pass), v, { valid: v.state === 'valid' }));
  } catch (err) {
    res.status(500).json({ valid: false, state: 'invalid', reason: 'error', error: err.message });
  }
});
router.post('/qr/:token/use', async (req, res) => {
  try {
    let txn = await byToken(req.params.token);
    if (!txn) return res.status(404).json({ valid: false, state: 'invalid', reason: 'not_found' });
    const pass = txn._pass || null;
    const event = await Event.findById(txn.event).select(EVENT_FIELDS + ' doorCode');
    const who = await doorAuth(req, event);
    if (!who) return res.status(403).json({ valid: false, reason: 'bad_code' });
    txn = (await reconcile(txn)) || txn;
    const eventOut = eventOutOf(event);
    if (pass) {
      /* one attendee of a group: this pass, and only this pass, is claimed - two phones, same second, one VALID */
      const v0 = verdict(txn, event, undefined, null);
      if (v0.state === 'invalid' || v0.state === 'not_active') return res.json(Object.assign(checkPayload(txn, eventOut, pass), v0, { valid: false }));
      const label = String((req.body && req.body.door) || '').slice(0, 40) || (who === 'console' ? 'Konsòl' : 'Pòt');
      const now = new Date();
      const won = await Transaction.findOneAndUpdate(
        { _id: txn._id, status: 'completed', passes: { $elemMatch: { token: pass.token, usedAt: null } } },
        { $set: { 'passes.$.usedAt': now, 'passes.$.usedBy': label }, $inc: { 'passes.$.useCount': 1, useCount: 1 } },
        { new: true }).select('+passes');
      if (won) {
        await Transaction.updateOne({ _id: txn._id, usedAt: null }, { $set: { usedAt: now, usedBy: label } });   // first of the group in
        const p2 = won.passes.find((p) => p.token === pass.token);
        return res.json(Object.assign(checkPayload(won, eventOut, p2), { firstUse: true, secondsAgo: 0, state: 'valid', reason: 'ok' }));
      }
      const again = await Transaction.findOneAndUpdate({ _id: txn._id, 'passes.token': pass.token }, { $inc: { 'passes.$.useCount': 1, useCount: 1 } }, { new: true }).select('+passes');
      const p3 = ((again || txn).passes || []).find((p) => p.token === pass.token) || pass;
      const secondsAgo = p3.usedAt ? Math.max(0, Math.round((Date.now() - new Date(p3.usedAt).getTime()) / 1000)) : null;
      return res.json(Object.assign(checkPayload(again || txn, eventOut, p3), { firstUse: false, secondsAgo, state: 'used', reason: 'used', valid: false }));
    }
    const v = verdict(txn, event);
    if (v.state === 'invalid' || v.state === 'not_active') return res.json(Object.assign(checkPayload(txn, eventOut), v, { valid: false }));
    const label = String((req.body && req.body.door) || '').slice(0, 40) || (who === 'console' ? 'Konsòl' : 'Pòt');
    // Whoever wins this update is the entry: two phones, same second, one VALID.
    const claimed = await Transaction.findOneAndUpdate(
      { _id: txn._id, status: 'completed', usedAt: null },
      { $set: { usedAt: new Date(), usedBy: label }, $inc: { useCount: 1 } },
      { new: true });
    if (claimed) return res.json(Object.assign(checkPayload(claimed, eventOut), { firstUse: true, secondsAgo: 0, state: 'valid', reason: 'ok' }));
    const again = await Transaction.findOneAndUpdate({ _id: txn._id }, { $inc: { useCount: 1 } }, { new: true });
    const cur = again || txn;
    const secondsAgo = cur.usedAt ? Math.max(0, Math.round((Date.now() - new Date(cur.usedAt).getTime()) / 1000)) : null;
    res.json(Object.assign(checkPayload(cur, eventOut), { firstUse: false, secondsAgo, state: 'used', reason: 'used', valid: false }));
  } catch (err) {
    res.status(500).json({ valid: false, state: 'invalid', reason: 'error', error: err.message });
  }
});

module.exports = router;
/* Exported for the background sweep in utils/ticketSweep.js. It calls THIS
   reconcile rather than repeating the logic, so there is one definition of
   what "confirm a payment" means and one atomic claim behind it. */
module.exports.reconcile = reconcile;
module.exports.salesClosed = salesClosed;
module.exports.haitiDay = () => haitiNow().day;
module.exports.deliverTicket = deliverTicket;
