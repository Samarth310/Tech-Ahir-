const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TIERS = [
  { id: 'VIP', label: 'VIP Front Pit', price: 250, rows: ['A', 'B'], seatsPerRow: 10 },
  { id: 'GOLD', label: 'Gold Floor', price: 160, rows: ['C', 'D', 'E'], seatsPerRow: 12 },
  { id: 'SILVER', label: 'Silver Lower Bowl', price: 95, rows: ['F', 'G', 'H'], seatsPerRow: 14 },
  { id: 'BRONZE', label: 'Bronze Balcony', price: 55, rows: ['I', 'J'], seatsPerRow: 16 },
];

const DEFAULT_HOLD_TTL_MS = 120_000;
const MIN_HOLD_TTL_MS = 5_000;
const MAX_HOLD_TTL_MS = 600_000;
const MAX_SEATS_PER_HOLD = 8;
const MAX_AUDIT_EVENTS = 150;

class BookingError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'BookingError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function createInitialSeats() {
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

class BookingEngine {
  /**
   * Single-writer atomic concert seat booking engine.
   * Guarantees zero double-booking, all-or-nothing holds, automatic TTL expiry,
   * and idempotent payments where expired holds are never charged.
   */
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.snapshotPath = options.snapshotPath || null;
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null;
    this.eventMeta = {
      id: 'midnight-arena-2026',
      title: 'Aether Echo — World Tour Finale',
      venue: 'Midnight Arena, Mumbai',
      dateLabel: 'Sat, Dec 19 · 8:00 PM IST',
    };

    this.seats = createInitialSeats();
    this.holds = new Map();
    this.bookings = new Map();
    this.idempotency = new Map();
    this.auditLog = [];
    this.metrics = {
      holdsCreated: 0,
      holdConflicts: 0,
      holdsExpired: 0,
      holdsReleased: 0,
      paymentsSucceeded: 0,
      paymentsRejectedExpired: 0,
      paymentsDeclined: 0,
      idempotentReplays: 0,
    };

    if (this.snapshotPath) {
      this._loadSnapshot();
    }
  }

  _recordAudit(type, summary, details = {}) {
    this.auditLog.unshift({
      id: crypto.randomUUID(),
      timestamp: this.now(),
      type,
      summary,
      details,
    });
    if (this.auditLog.length > MAX_AUDIT_EVENTS) {
      this.auditLog.length = MAX_AUDIT_EVENTS;
    }
  }

  _persistSnapshot() {
    if (!this.snapshotPath) return;
    const dir = path.dirname(this.snapshotPath);
    fs.mkdirSync(dir, { recursive: true });
    const payload = {
      seats: Array.from(this.seats.values()),
      holds: Array.from(this.holds.values()),
      bookings: Array.from(this.bookings.values()),
      idempotency: Array.from(this.idempotency.entries()),
      auditLog: this.auditLog,
      metrics: this.metrics,
    };
    const tmpPath = `${this.snapshotPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.snapshotPath);
  }

  _loadSnapshot() {
    if (!this.snapshotPath || !fs.existsSync(this.snapshotPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.snapshotPath, 'utf8'));
      if (Array.isArray(raw.seats)) {
        this.seats = new Map(raw.seats.map((s) => [s.id, s]));
      }
      if (Array.isArray(raw.holds)) {
        this.holds = new Map(raw.holds.map((h) => [h.id, h]));
      }
      if (Array.isArray(raw.bookings)) {
        this.bookings = new Map(raw.bookings.map((b) => [b.id, b]));
      }
      if (Array.isArray(raw.idempotency)) {
        this.idempotency = new Map(raw.idempotency);
      }
      if (Array.isArray(raw.auditLog)) {
        this.auditLog = raw.auditLog.slice(0, MAX_AUDIT_EVENTS);
      }
      if (raw.metrics) {
        this.metrics = { ...this.metrics, ...raw.metrics };
      }
      this.sweepExpired();
    } catch {
      // Corrupt snapshot falls back cleanly to initial state
    }
  }

  _emitChange(reason, extra = {}) {
    if (this.onChange) {
      this.onChange({
        reason,
        timestamp: this.now(),
        ...extra,
        snapshot: this.getSnapshot(),
      });
    }
  }

  /**
   * Lazily and actively expires all holds whose TTL has elapsed.
   * Returns the list of expired holds released in this sweep.
   */
  sweepExpired() {
    const currentTime = this.now();
    const expiredHolds = [];

    for (const hold of this.holds.values()) {
      if (hold.status === 'ACTIVE' && currentTime >= hold.expiresAt) {
        hold.status = 'EXPIRED';
        hold.expiredAt = currentTime;

        for (const seatId of hold.seatIds) {
          const seat = this.seats.get(seatId);
          if (seat && seat.status === 'HELD' && seat.holdId === hold.id) {
            seat.status = 'AVAILABLE';
            seat.holdId = null;
            seat.heldBy = null;
            seat.holdExpiresAt = null;
          }
        }

        this.metrics.holdsExpired += 1;
        this._recordAudit(
          'HOLD_EXPIRED',
          `Hold ${hold.id.slice(0, 8)} expired — ${hold.seatIds.join(', ')} returned to sale`,
          { holdId: hold.id, userId: hold.userId, seatIds: hold.seatIds }
        );
        expiredHolds.push(hold);
      }
    }

    if (expiredHolds.length > 0) {
      this._persistSnapshot();
      this._emitChange('holds_expired', {
        expiredHoldIds: expiredHolds.map((h) => h.id),
      });
    }

    return expiredHolds;
  }

  getSnapshot() {
    this.sweepExpired();
    const seats = Array.from(this.seats.values());
    const counts = {
      total: seats.length,
      available: 0,
      held: 0,
      sold: 0,
      revenue: 0,
    };

    for (const seat of seats) {
      if (seat.status === 'AVAILABLE') counts.available += 1;
      else if (seat.status === 'HELD') counts.held += 1;
      else if (seat.status === 'SOLD') {
        counts.sold += 1;
        counts.revenue += seat.price;
      }
    }

    const activeHolds = Array.from(this.holds.values()).filter((h) => h.status === 'ACTIVE');
    const recentBookings = Array.from(this.bookings.values())
      .sort((a, b) => b.paidAt - a.paidAt)
      .slice(0, 20);

    return {
      serverTime: this.now(),
      event: this.eventMeta,
      tiers: TIERS,
      counts,
      seats,
      activeHolds,
      recentBookings,
      auditLog: this.auditLog.slice(0, 35),
      metrics: { ...this.metrics },
    };
  }

  createHold({ seatIds, userId, ttlMs = DEFAULT_HOLD_TTL_MS }) {
    this.sweepExpired();

    const cleanUser = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUser) {
      throw new BookingError(400, 'INVALID_USER', 'userId is required to hold seats.');
    }

    if (!Array.isArray(seatIds) || seatIds.length === 0) {
      throw new BookingError(400, 'EMPTY_SELECTION', 'Select at least one seat to hold.');
    }

    const uniqueSeatIds = [...new Set(seatIds.map((id) => String(id).trim()).filter(Boolean))];
    if (uniqueSeatIds.length === 0) {
      throw new BookingError(400, 'EMPTY_SELECTION', 'Select at least one valid seat.');
    }
    if (uniqueSeatIds.length > MAX_SEATS_PER_HOLD) {
      throw new BookingError(
        400,
        'MAX_SEATS_EXCEEDED',
        `You can hold at most ${MAX_SEATS_PER_HOLD} seats in a single reservation.`
      );
    }

    const numericTtl = Number(ttlMs);
    if (!Number.isFinite(numericTtl) || numericTtl < MIN_HOLD_TTL_MS || numericTtl > MAX_HOLD_TTL_MS) {
      throw new BookingError(
        400,
        'INVALID_TTL',
        `ttlMs must be between ${MIN_HOLD_TTL_MS} and ${MAX_HOLD_TTL_MS} ms.`
      );
    }

    const missing = [];
    const conflicts = [];
    let totalAmount = 0;

    for (const seatId of uniqueSeatIds) {
      const seat = this.seats.get(seatId);
      if (!seat) {
        missing.push(seatId);
        continue;
      }
      if (seat.status !== 'AVAILABLE') {
        conflicts.push({
          seatId: seat.id,
          status: seat.status,
          heldBy: seat.heldBy,
          soldTo: seat.soldTo,
          holdExpiresAt: seat.holdExpiresAt,
        });
      }
      totalAmount += seat.price;
    }

    if (missing.length > 0) {
      throw new BookingError(404, 'SEAT_NOT_FOUND', `Unknown seat(s): ${missing.join(', ')}`, {
        missing,
      });
    }

    if (conflicts.length > 0) {
      this.metrics.holdConflicts += 1;
      this._recordAudit(
        'HOLD_CONFLICT',
        `${cleanUser} blocked on ${conflicts.map((c) => c.seatId).join(', ')} (already ${conflicts[0].status})`,
        { userId: cleanUser, conflicts }
      );
      this._persistSnapshot();
      throw new BookingError(
        409,
        'SEAT_CONFLICT',
        `Seat(s) ${conflicts.map((c) => c.seatId).join(', ')} are no longer available.`,
        { conflicts }
      );
    }

    const createdAt = this.now();
    const expiresAt = createdAt + numericTtl;
    const holdId = `hold_${crypto.randomUUID().slice(0, 12)}`;

    const hold = {
      id: holdId,
      userId: cleanUser,
      seatIds: uniqueSeatIds,
      totalAmount,
      status: 'ACTIVE',
      createdAt,
      expiresAt,
      ttlMs: numericTtl,
    };

    for (const seatId of uniqueSeatIds) {
      const seat = this.seats.get(seatId);
      seat.status = 'HELD';
      seat.holdId = holdId;
      seat.heldBy = cleanUser;
      seat.holdExpiresAt = expiresAt;
    }

    this.holds.set(holdId, hold);
    this.metrics.holdsCreated += 1;
    this._recordAudit(
      'HOLD_CREATED',
      `${cleanUser} held ${uniqueSeatIds.join(', ')} for ${Math.round(numericTtl / 1000)}s ($${totalAmount})`,
      { holdId, userId: cleanUser, seatIds: uniqueSeatIds, expiresAt }
    );

    this._persistSnapshot();
    this._emitChange('hold_created', { hold });
    return { ...hold };
  }

  releaseHold({ holdId, userId }) {
    this.sweepExpired();

    const hold = this.holds.get(holdId);
    if (!hold) {
      throw new BookingError(404, 'HOLD_NOT_FOUND', 'Hold not found.');
    }
    if (userId && hold.userId !== userId) {
      throw new BookingError(403, 'HOLD_FORBIDDEN', 'You cannot release another buyer’s hold.');
    }
    if (hold.status !== 'ACTIVE') {
      throw new BookingError(409, 'HOLD_NOT_ACTIVE', `Hold is already ${hold.status}.`, {
        status: hold.status,
      });
    }

    hold.status = 'RELEASED';
    hold.releasedAt = this.now();

    for (const seatId of hold.seatIds) {
      const seat = this.seats.get(seatId);
      if (seat && seat.status === 'HELD' && seat.holdId === hold.id) {
        seat.status = 'AVAILABLE';
        seat.holdId = null;
        seat.heldBy = null;
        seat.holdExpiresAt = null;
      }
    }

    this.metrics.holdsReleased += 1;
    this._recordAudit(
      'HOLD_RELEASED',
      `${hold.userId} released ${hold.seatIds.join(', ')} back to sale`,
      { holdId: hold.id, userId: hold.userId, seatIds: hold.seatIds }
    );

    this._persistSnapshot();
    this._emitChange('hold_released', { holdId: hold.id });
    return { ...hold };
  }

  payHold({ holdId, userId, idempotencyKey, paymentMethod = 'card', simulateOutcome = 'success' }) {
    this.sweepExpired();

    const cleanUser = typeof userId === 'string' ? userId.trim() : '';
    const cleanKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';

    if (!cleanUser) {
      throw new BookingError(400, 'INVALID_USER', 'userId is required to pay.');
    }
    if (!cleanKey) {
      throw new BookingError(400, 'MISSING_IDEMPOTENCY_KEY', 'idempotencyKey is required for safe payment.');
    }

    const requestFingerprint = `${holdId}:${cleanUser}:${paymentMethod}:${simulateOutcome}`;
    const cached = this.idempotency.get(cleanKey);
    if (cached) {
      if (cached.fingerprint !== requestFingerprint) {
        throw new BookingError(
          422,
          'IDEMPOTENCY_CONFLICT',
          'This idempotencyKey was already used for a different payment request.',
          { charged: false }
        );
      }

      this.metrics.idempotentReplays += 1;
      this._recordAudit(
        'PAYMENT_IDEMPOTENT_REPLAY',
        `Idempotent replay for ${cleanUser} (key ${cleanKey.slice(0, 10)}) — prevented double charge`,
        { holdId, userId: cleanUser, idempotencyKey: cleanKey }
      );
      this._persistSnapshot();

      if (cached.error) {
        throw new BookingError(cached.error.status, cached.error.code, cached.error.message, {
          ...cached.error.extra,
          idempotentReplay: true,
        });
      }

      return {
        ...cached.response,
        idempotentReplay: true,
      };
    }

    const hold = this.holds.get(holdId);
    if (!hold) {
      throw new BookingError(404, 'HOLD_NOT_FOUND', 'Hold not found. No charge was made.', {
        charged: false,
      });
    }
    if (hold.userId !== cleanUser) {
      throw new BookingError(403, 'HOLD_FORBIDDEN', 'This hold belongs to another buyer. No charge was made.', {
        charged: false,
      });
    }

    if (hold.status === 'EXPIRED') {
      this.metrics.paymentsRejectedExpired += 1;
      this._recordAudit(
        'PAYMENT_REJECTED_EXPIRED',
        `Payment blocked for ${cleanUser} on ${hold.seatIds.join(', ')} — hold expired, $0 charged`,
        { holdId, userId: cleanUser, seatIds: hold.seatIds }
      );
      const errInfo = {
        status: 410,
        code: 'HOLD_EXPIRED',
        message: 'Your seat hold expired before payment completed. You were NOT charged.',
        extra: { charged: false, holdStatus: 'EXPIRED' },
      };
      this.idempotency.set(cleanKey, { fingerprint: requestFingerprint, error: errInfo });
      this._persistSnapshot();
      throw new BookingError(errInfo.status, errInfo.code, errInfo.message, errInfo.extra);
    }

    if (hold.status === 'PAID') {
      throw new BookingError(409, 'HOLD_ALREADY_PAID', 'This hold has already been paid with a different key.', {
        charged: false,
      });
    }

    if (hold.status !== 'ACTIVE') {
      throw new BookingError(409, 'HOLD_NOT_ACTIVE', `Cannot pay for a ${hold.status} hold. No charge was made.`, {
        charged: false,
      });
    }

    // Defensive check: verify every seat is still strictly held by this exact hold
    for (const seatId of hold.seatIds) {
      const seat = this.seats.get(seatId);
      if (!seat || seat.status !== 'HELD' || seat.holdId !== hold.id) {
        throw new BookingError(
          409,
          'SEAT_OWNERSHIP_LOST',
          `Seat ${seatId} is no longer held by this reservation. No charge was made.`,
          { charged: false }
        );
      }
    }

    if (simulateOutcome === 'declined') {
      this.metrics.paymentsDeclined += 1;
      this._recordAudit(
        'PAYMENT_DECLINED',
        `Card declined for ${cleanUser} on ${hold.seatIds.join(', ')} — hold kept active so buyer can retry`,
        { holdId, userId: cleanUser }
      );
      const errInfo = {
        status: 402,
        code: 'PAYMENT_DECLINED',
        message: 'Card was declined. Your hold remains active until its timer expires.',
        extra: { charged: false, expiresAt: hold.expiresAt },
      };
      this.idempotency.set(cleanKey, { fingerprint: requestFingerprint, error: errInfo });
      this._persistSnapshot();
      throw new BookingError(errInfo.status, errInfo.code, errInfo.message, errInfo.extra);
    }

    const paidAt = this.now();
    const bookingId = `bk_${crypto.randomUUID().slice(0, 12)}`;

    hold.status = 'PAID';
    hold.paidAt = paidAt;
    hold.bookingId = bookingId;

    for (const seatId of hold.seatIds) {
      const seat = this.seats.get(seatId);
      seat.status = 'SOLD';
      seat.holdId = null;
      seat.heldBy = null;
      seat.holdExpiresAt = null;
      seat.bookingId = bookingId;
      seat.soldTo = cleanUser;
      seat.soldAt = paidAt;
    }

    const booking = {
      id: bookingId,
      holdId: hold.id,
      userId: cleanUser,
      seatIds: [...hold.seatIds],
      totalAmount: hold.totalAmount,
      paymentMethod,
      paidAt,
      charged: true,
    };

    this.bookings.set(bookingId, booking);
    this.metrics.paymentsSucceeded += 1;
    this._recordAudit(
      'PAYMENT_SUCCEEDED',
      `${cleanUser} purchased ${hold.seatIds.join(', ')} for $${hold.totalAmount} (${bookingId})`,
      { bookingId, holdId: hold.id, userId: cleanUser, seatIds: hold.seatIds, totalAmount: hold.totalAmount }
    );

    const response = {
      ...booking,
      idempotentReplay: false,
    };
    this.idempotency.set(cleanKey, { fingerprint: requestFingerprint, response });

    this._persistSnapshot();
    this._emitChange('payment_succeeded', { booking });
    return response;
  }

  resetArena() {
    this.seats = createInitialSeats();
    this.holds.clear();
    this.bookings.clear();
    this.idempotency.clear();
    this.auditLog = [];
    this.metrics = {
      holdsCreated: 0,
      holdConflicts: 0,
      holdsExpired: 0,
      holdsReleased: 0,
      paymentsSucceeded: 0,
      paymentsRejectedExpired: 0,
      paymentsDeclined: 0,
      idempotentReplays: 0,
    };
    this._recordAudit('ARENA_RESET', 'Arena inventory reset — all 130 seats available');
    this._persistSnapshot();
    this._emitChange('arena_reset');
    return this.getSnapshot();
  }

  verifyInvariants() {
    const violations = [];
    const seenSoldSeats = new Set();

    for (const seat of this.seats.values()) {
      if (seat.status === 'SOLD') {
        if (!seat.bookingId || !seat.soldTo) {
          violations.push(`Sold seat ${seat.id} missing bookingId/soldTo`);
        }
        if (seat.holdId || seat.heldBy) {
          violations.push(`Sold seat ${seat.id} still has hold metadata`);
        }
        if (seenSoldSeats.has(seat.id)) {
          violations.push(`Seat ${seat.id} sold multiple times`);
        }
        seenSoldSeats.add(seat.id);
      } else if (seat.status === 'HELD') {
        const hold = this.holds.get(seat.holdId);
        if (!hold || hold.status !== 'ACTIVE' || !hold.seatIds.includes(seat.id)) {
          violations.push(`Held seat ${seat.id} has invalid hold reference ${seat.holdId}`);
        }
      } else if (seat.status === 'AVAILABLE') {
        if (seat.holdId || seat.bookingId) {
          violations.push(`Available seat ${seat.id} has stale metadata`);
        }
      } else {
        violations.push(`Unknown seat status ${seat.status} on ${seat.id}`);
      }
    }

    const bookingSeatCounts = new Map();
    for (const booking of this.bookings.values()) {
      for (const seatId of booking.seatIds) {
        bookingSeatCounts.set(seatId, (bookingSeatCounts.get(seatId) || 0) + 1);
        const seat = this.seats.get(seatId);
        if (!seat || seat.status !== 'SOLD' || seat.bookingId !== booking.id) {
          violations.push(`Booking ${booking.id} seat ${seatId} does not match seat record`);
        }
      }
    }

    for (const [seatId, count] of bookingSeatCounts.entries()) {
      if (count > 1) {
        violations.push(`Seat ${seatId} appears in ${count} bookings`);
      }
    }

    return { ok: violations.length === 0, violations };
  }
}

module.exports = {
  BookingEngine,
  BookingError,
  TIERS,
  DEFAULT_HOLD_TTL_MS,
};
