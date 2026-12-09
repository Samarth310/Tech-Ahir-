(function attachBrowserEngine(global) {
  const TIERS = [
    { id: 'VIP', label: 'VIP Front Pit', price: 250, rows: ['A', 'B'], seatsPerRow: 10 },
    { id: 'GOLD', label: 'Gold Floor', price: 160, rows: ['C', 'D', 'E'], seatsPerRow: 12 },
    { id: 'SILVER', label: 'Silver Lower Bowl', price: 95, rows: ['F', 'G', 'H'], seatsPerRow: 14 },
    { id: 'BRONZE', label: 'Bronze Balcony', price: 55, rows: ['I', 'J'], seatsPerRow: 16 },
  ];

  function createSeats() {
    const seats = new Map();
    for (const tier of TIERS) {
      for (const row of tier.rows) {
        for (let num = 1; num <= tier.seatsPerRow; num += 1) {
          const id = `${tier.id}-${row}${num}`;
          seats.set(id, {
            id,
            tier: tier.id,
            tierLabel: tier.label,
            row,
            number: num,
            price: tier.price,
            status: 'AVAILABLE',
            holdId: null,
            heldBy: null,
            holdExpiresAt: null,
            bookingId: null,
            soldTo: null,
            soldAt: null,
          });
        }
      }
    }
    return seats;
  }

  function randomId(prefix) {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return `${prefix}_${global.crypto.randomUUID().slice(0, 12)}`;
    }
    return `${prefix}_${Math.random().toString(36).slice(2, 12)}`;
  }

  class BrowserBookingEngine {
    constructor(onChange) {
      this.onChange = onChange;
      this.seats = createSeats();
      this.holds = new Map();
      this.bookings = new Map();
      this.idempotency = new Map();
      this.auditLog = [];
      this.eventMeta = {
        id: 'midnight-arena-2026',
        title: 'Aether Echo — World Tour Finale',
        venue: 'Midnight Arena, Mumbai',
        dateLabel: 'Sat, Dec 19 · 8:00 PM IST',
      };
      this.timer = setInterval(() => this.sweepExpired(), 250);
    }

    _recordAudit(type, summary) {
      this.auditLog.unshift({
        id: randomId('evt'),
        timestamp: Date.now(),
        type,
        summary,
      });
      if (this.auditLog.length > 80) this.auditLog.length = 80;
    }

    sweepExpired() {
      const now = Date.now();
      let changed = false;
      for (const hold of this.holds.values()) {
        if (hold.status === 'ACTIVE' && now >= hold.expiresAt) {
          hold.status = 'EXPIRED';
          for (const seatId of hold.seatIds) {
            const seat = this.seats.get(seatId);
            if (seat && seat.status === 'HELD' && seat.holdId === hold.id) {
              seat.status = 'AVAILABLE';
              seat.holdId = null;
              seat.heldBy = null;
              seat.holdExpiresAt = null;
            }
          }
          this._recordAudit(
            'HOLD_EXPIRED',
            `Hold ${hold.id.slice(0, 8)} expired — ${hold.seatIds.join(', ')} returned to sale`
          );
          changed = true;
        }
      }
      if (changed && this.onChange) {
        this.onChange(this.getSnapshot());
      }
    }

    getSnapshot() {
      this.sweepExpired();
      const seats = Array.from(this.seats.values());
      const counts = { total: seats.length, available: 0, held: 0, sold: 0, revenue: 0 };
      for (const s of seats) {
        if (s.status === 'AVAILABLE') counts.available += 1;
        else if (s.status === 'HELD') counts.held += 1;
        else if (s.status === 'SOLD') {
          counts.sold += 1;
          counts.revenue += s.price;
        }
      }
      return {
        serverTime: Date.now(),
        event: this.eventMeta,
        tiers: TIERS,
        counts,
        seats,
        activeHolds: Array.from(this.holds.values()).filter((h) => h.status === 'ACTIVE'),
        auditLog: this.auditLog.slice(0, 35),
      };
    }

    verifyInvariants() {
      for (const seat of this.seats.values()) {
        if (seat.status === 'HELD') {
          const h = this.holds.get(seat.holdId);
          if (!h || h.status !== 'ACTIVE') return { ok: false };
        }
      }
      return { ok: true };
    }

    createHold({ seatIds, userId, ttlMs = 15000 }) {
      this.sweepExpired();
      const unique = [...new Set(seatIds)];
      const conflicts = [];
      let totalAmount = 0;

      for (const seatId of unique) {
        const seat = this.seats.get(seatId);
        if (!seat || seat.status !== 'AVAILABLE') {
          conflicts.push({ seatId });
        } else {
          totalAmount += seat.price;
        }
      }

      if (conflicts.length > 0) {
        this._recordAudit(
          'HOLD_CONFLICT',
          `${userId} blocked on ${conflicts.map((c) => c.seatId).join(', ')}`
        );
        if (this.onChange) this.onChange(this.getSnapshot());
        const err = new Error(`Seat(s) ${conflicts.map((c) => c.seatId).join(', ')} are no longer available.`);
        err.status = 409;
        throw err;
      }

      const now = Date.now();
      const hold = {
        id: randomId('hold'),
        userId,
        seatIds: unique,
        totalAmount,
        status: 'ACTIVE',
        createdAt: now,
        expiresAt: now + Number(ttlMs),
        ttlMs: Number(ttlMs),
      };

      for (const seatId of unique) {
        const seat = this.seats.get(seatId);
        seat.status = 'HELD';
        seat.holdId = hold.id;
        seat.heldBy = userId;
        seat.holdExpiresAt = hold.expiresAt;
      }

      this.holds.set(hold.id, hold);
      this._recordAudit(
        'HOLD_CREATED',
        `${userId} held ${unique.join(', ')} for ${Math.round(ttlMs / 1000)}s ($${totalAmount})`
      );
      if (this.onChange) this.onChange(this.getSnapshot());
      return { hold };
    }

    releaseHold({ holdId, userId }) {
      this.sweepExpired();
      const hold = this.holds.get(holdId);
      if (!hold || hold.status !== 'ACTIVE' || hold.userId !== userId) {
        const err = new Error('Hold cannot be released.');
        err.status = 409;
        throw err;
      }
      hold.status = 'RELEASED';
      for (const seatId of hold.seatIds) {
        const seat = this.seats.get(seatId);
        if (seat && seat.holdId === hold.id) {
          seat.status = 'AVAILABLE';
          seat.holdId = null;
          seat.heldBy = null;
          seat.holdExpiresAt = null;
        }
      }
      this._recordAudit('HOLD_RELEASED', `${userId} released ${hold.seatIds.join(', ')} back to sale`);
      if (this.onChange) this.onChange(this.getSnapshot());
      return { hold };
    }

    payHold({ holdId, userId, idempotencyKey, paymentMethod, simulateOutcome }) {
      this.sweepExpired();
      const fingerprint = `${holdId}:${userId}:${paymentMethod}:${simulateOutcome}`;
      const cached = this.idempotency.get(idempotencyKey);
      if (cached) {
        if (cached.fingerprint !== fingerprint) {
          const err = new Error('Idempotency key reused with different payload.');
          err.status = 422;
          throw err;
        }
        this._recordAudit(
          'PAYMENT_IDEMPOTENT_REPLAY',
          `Idempotent replay for ${userId} (key ${idempotencyKey.slice(0, 10)}) — prevented double charge`
        );
        if (this.onChange) this.onChange(this.getSnapshot());
        return { receipt: { ...cached.receipt, idempotentReplay: true } };
      }

      const hold = this.holds.get(holdId);
      if (!hold || hold.status === 'EXPIRED') {
        this._recordAudit('PAYMENT_REJECTED_EXPIRED', `Payment blocked for ${userId} — hold expired, $0 charged`);
        if (this.onChange) this.onChange(this.getSnapshot());
        const err = new Error('Your seat hold expired before payment completed. You were NOT charged.');
        err.status = 410;
        throw err;
      }

      if (simulateOutcome === 'declined') {
        this._recordAudit('PAYMENT_DECLINED', `Card declined for ${userId} — hold kept active`);
        if (this.onChange) this.onChange(this.getSnapshot());
        const err = new Error('Card was declined. Your hold remains active until its timer expires.');
        err.status = 402;
        throw err;
      }

      const paidAt = Date.now();
      const bookingId = randomId('bk');
      hold.status = 'PAID';
      for (const seatId of hold.seatIds) {
        const seat = this.seats.get(seatId);
        seat.status = 'SOLD';
        seat.holdId = null;
        seat.heldBy = null;
        seat.holdExpiresAt = null;
        seat.bookingId = bookingId;
        seat.soldTo = userId;
        seat.soldAt = paidAt;
      }

      const receipt = {
        id: bookingId,
        holdId: hold.id,
        userId,
        seatIds: [...hold.seatIds],
        totalAmount: hold.totalAmount,
        paymentMethod,
        paidAt,
        charged: true,
        idempotentReplay: false,
      };
      this.bookings.set(bookingId, receipt);
      this.idempotency.set(idempotencyKey, { fingerprint, receipt });
      this._recordAudit('PAYMENT_SUCCEEDED', `${userId} purchased ${hold.seatIds.join(', ')} for $${hold.totalAmount}`);
      if (this.onChange) this.onChange(this.getSnapshot());
      return { receipt };
    }

    resetArena() {
      this.seats = createSeats();
      this.holds.clear();
      this.bookings.clear();
      this.idempotency.clear();
      this.auditLog = [];
      this._recordAudit('ARENA_RESET', 'Arena inventory reset — all 130 seats available');
      const snap = this.getSnapshot();
      if (this.onChange) this.onChange(snap);
      return snap;
    }
  }

  global.BrowserBookingEngine = BrowserBookingEngine;
})(window);
