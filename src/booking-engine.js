const crypto = require('node:crypto');
const { createDatabase } = require('./db');

const DEFAULT_CONCERT_ID = 'aether-echo-mumbai';
const DEFAULT_HOLD_TTL_MS = 120_000;
const MIN_HOLD_TTL_MS = 5_000;
const MAX_HOLD_TTL_MS = 600_000;
const MAX_SEATS_PER_HOLD = 8;

class BookingError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'BookingError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

class BookingEngine {
  /**
   * SQLite-backed ACID concert seat booking engine.
   * Supports multiple concerts, atomic all-or-nothing holds, automatic TTL expiry,
   * idempotent payments, user booking history, and support messages.
   */
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null;

    if (options.db) {
      this.db = options.db;
      this.getDatabaseStatus = options.getDatabaseStatus || (() => ({ driver: 'sqlite' }));
    } else {
      const initialized = createDatabase({ dbPath: options.dbPath });
      this.db = initialized.db;
      this.getDatabaseStatus = initialized.getDatabaseStatus;
    }
  }

  _runInTx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  _recordAudit(concertId, type, summary) {
    this.db
      .prepare(
        'INSERT INTO audit_log (id, concert_id, timestamp, type, summary) VALUES (?, ?, ?, ?, ?)'
      )
      .run(crypto.randomUUID(), concertId, this.now(), type, summary);
  }

  _emitChange(concertId, reason, extra = {}) {
    if (this.onChange) {
      this.onChange({
        concertId,
        reason,
        timestamp: this.now(),
        ...extra,
        snapshot: this.getSnapshot(concertId),
      });
    }
  }

  _getConcertRow(concertId = DEFAULT_CONCERT_ID) {
    const row = this.db
      .prepare('SELECT * FROM concerts WHERE id = ?')
      .get(concertId);
    if (!row) {
      throw new BookingError(404, 'CONCERT_NOT_FOUND', `Concert "${concertId}" was not found.`);
    }
    return row;
  }

  _mapSeatRow(row) {
    return {
      id: row.seat_id,
      concertId: row.concert_id,
      tier: row.tier,
      tierLabel: row.tier_label,
      row: row.row_label,
      number: row.seat_number,
      price: row.price,
      status: row.status,
      holdId: row.hold_id,
      heldBy: row.held_by,
      heldByUserId: row.held_by_user_id,
      holdExpiresAt: row.hold_expires_at,
      bookingId: row.booking_id,
      soldTo: row.sold_to,
      soldToUserId: row.sold_to_user_id,
      soldAt: row.sold_at,
    };
  }

  _mapHoldRow(row) {
    return {
      id: row.id,
      concertId: row.concert_id,
      userId: row.user_id,
      userLabel: row.user_label,
      seatIds: JSON.parse(row.seat_ids_json),
      totalAmount: row.total_amount,
      status: row.status,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      ttlMs: row.ttl_ms,
      bookingId: row.booking_id,
      paidAt: row.paid_at,
    };
  }

  _sweepExpiredInTx(concertId = null) {
    const now = this.now();
    const rows = concertId
      ? this.db
          .prepare(
            "SELECT * FROM holds WHERE concert_id = ? AND status = 'ACTIVE' AND expires_at <= ?"
          )
          .all(concertId, now)
      : this.db
          .prepare("SELECT * FROM holds WHERE status = 'ACTIVE' AND expires_at <= ?")
          .all(now);

    if (rows.length === 0) return [];

    const markExpired = this.db.prepare(
      "UPDATE holds SET status = 'EXPIRED' WHERE id = ?"
    );
    const releaseSeat = this.db.prepare(
      `UPDATE seats
       SET status = 'AVAILABLE', hold_id = NULL, held_by = NULL, held_by_user_id = NULL, hold_expires_at = NULL
       WHERE concert_id = ? AND seat_id = ? AND status = 'HELD' AND hold_id = ?`
    );

    const expired = [];
    for (const row of rows) {
      markExpired.run(row.id);
      const seatIds = JSON.parse(row.seat_ids_json);
      for (const seatId of seatIds) {
        releaseSeat.run(row.concert_id, seatId, row.id);
      }
      this._recordAudit(
        row.concert_id,
        'HOLD_EXPIRED',
        `Hold ${row.id.slice(0, 8)} expired — ${seatIds.join(', ')} returned to sale`
      );
      expired.push({
        id: row.id,
        concertId: row.concert_id,
        seatIds,
      });
    }
    return expired;
  }

  sweepExpired(concertId = null) {
    const expired = this._runInTx(() => this._sweepExpiredInTx(concertId));
    if (expired.length > 0 && this.onChange) {
      const affectedConcerts = [...new Set(expired.map((e) => e.concertId))];
      for (const cid of affectedConcerts) {
        this._emitChange(cid, 'holds_expired');
      }
    }
    return expired;
  }

  listConcerts() {
    this.sweepExpired();
    const concertRows = this.db.prepare('SELECT * FROM concerts').all();
    const statsRows = this.db
      .prepare(
        `SELECT concert_id,
                COUNT(*) AS total,
                SUM(CASE WHEN status = 'AVAILABLE' THEN 1 ELSE 0 END) AS available,
                SUM(CASE WHEN status = 'HELD' THEN 1 ELSE 0 END) AS held,
                SUM(CASE WHEN status = 'SOLD' THEN 1 ELSE 0 END) AS sold,
                MIN(price) AS min_price,
                MAX(price) AS max_price
         FROM seats
         GROUP BY concert_id`
      )
      .all();

    const statsByConcert = new Map(statsRows.map((s) => [s.concert_id, s]));

    return concertRows.map((c) => {
      const s = statsByConcert.get(c.id) || {
        total: 0,
        available: 0,
        held: 0,
        sold: 0,
        min_price: 0,
        max_price: 0,
      };
      return {
        id: c.id,
        title: c.title,
        artist: c.artist,
        genre: c.genre,
        city: c.city,
        venue: c.venue,
        dateLabel: c.date_label,
        description: c.description,
        accent: c.accent,
        tiers: JSON.parse(c.tiers_json),
        counts: {
          total: s.total,
          available: s.available,
          held: s.held,
          sold: s.sold,
          minPrice: s.min_price,
          maxPrice: s.max_price,
        },
      };
    });
  }

  getSnapshot(concertId = DEFAULT_CONCERT_ID) {
    this.sweepExpired(concertId);
    const concert = this._getConcertRow(concertId);

    const seatRows = this.db
      .prepare('SELECT * FROM seats WHERE concert_id = ?')
      .all(concertId);

    const tierOrder = { VIP: 0, GOLD: 1, SILVER: 2, BRONZE: 3 };
    const seats = seatRows.map((r) => this._mapSeatRow(r)).sort((a, b) => {
      const td = (tierOrder[a.tier] ?? 9) - (tierOrder[b.tier] ?? 9);
      if (td !== 0) return td;
      if (a.row !== b.row) return a.row.localeCompare(b.row);
      return a.number - b.number;
    });

    const counts = { total: seats.length, available: 0, held: 0, sold: 0, revenue: 0 };
    for (const s of seats) {
      if (s.status === 'AVAILABLE') counts.available += 1;
      else if (s.status === 'HELD') counts.held += 1;
      else if (s.status === 'SOLD') {
        counts.sold += 1;
        counts.revenue += s.price;
      }
    }

    const activeHoldRows = this.db
      .prepare("SELECT * FROM holds WHERE concert_id = ? AND status = 'ACTIVE'")
      .all(concertId);

    const auditRows = this.db
      .prepare(
        'SELECT id, timestamp, type, summary FROM audit_log WHERE concert_id = ? ORDER BY timestamp DESC LIMIT 35'
      )
      .all(concertId);

    return {
      serverTime: this.now(),
      concertId: concert.id,
      event: {
        id: concert.id,
        title: concert.title,
        artist: concert.artist,
        genre: concert.genre,
        city: concert.city,
        venue: concert.venue,
        dateLabel: concert.date_label,
        description: concert.description,
        accent: concert.accent,
      },
      tiers: JSON.parse(concert.tiers_json),
      counts,
      seats,
      activeHolds: activeHoldRows.map((r) => this._mapHoldRow(r)),
      auditLog: auditRows.map((a) => ({
        id: a.id,
        timestamp: a.timestamp,
        type: a.type,
        summary: a.summary,
      })),
    };
  }

  createHold({ concertId = DEFAULT_CONCERT_ID, seatIds, userId, userLabel, ttlMs = DEFAULT_HOLD_TTL_MS }) {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    const cleanLabel = typeof userLabel === 'string' && userLabel.trim() ? userLabel.trim() : cleanUserId;
    if (!cleanUserId) {
      throw new BookingError(401, 'AUTH_REQUIRED', 'Sign in with your Gmail account to hold seats.');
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

    const result = this._runInTx(() => {
      this._getConcertRow(concertId);
      this._sweepExpiredInTx(concertId);

      const getSeat = this.db.prepare(
        'SELECT * FROM seats WHERE concert_id = ? AND seat_id = ?'
      );

      const missing = [];
      const conflicts = [];
      let totalAmount = 0;

      for (const seatId of uniqueSeatIds) {
        const seat = getSeat.get(concertId, seatId);
        if (!seat) {
          missing.push(seatId);
          continue;
        }
        if (seat.status !== 'AVAILABLE') {
          conflicts.push({
            seatId: seat.seat_id,
            status: seat.status,
            heldBy: seat.held_by,
            soldTo: seat.sold_to,
            holdExpiresAt: seat.hold_expires_at,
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
        this._recordAudit(
          concertId,
          'HOLD_CONFLICT',
          `${cleanLabel} blocked on ${conflicts.map((c) => c.seatId).join(', ')} (${conflicts[0].status})`
        );
        return { conflictError: conflicts };
      }

      const createdAt = this.now();
      const expiresAt = createdAt + numericTtl;
      const holdId = `hold_${crypto.randomUUID().slice(0, 12)}`;

      this.db
        .prepare(
          `INSERT INTO holds (
            id, concert_id, user_id, user_label, seat_ids_json, total_amount, status, created_at, expires_at, ttl_ms
          ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`
        )
        .run(
          holdId,
          concertId,
          cleanUserId,
          cleanLabel,
          JSON.stringify(uniqueSeatIds),
          totalAmount,
          createdAt,
          expiresAt,
          numericTtl
        );

      const lockSeat = this.db.prepare(
        `UPDATE seats
         SET status = 'HELD', hold_id = ?, held_by = ?, held_by_user_id = ?, hold_expires_at = ?
         WHERE concert_id = ? AND seat_id = ? AND status = 'AVAILABLE'`
      );

      for (const seatId of uniqueSeatIds) {
        const info = lockSeat.run(holdId, cleanLabel, cleanUserId, expiresAt, concertId, seatId);
        if (info.changes !== 1) {
          throw new BookingError(409, 'SEAT_CONFLICT', `Seat ${seatId} was claimed concurrently.`);
        }
      }

      this._recordAudit(
        concertId,
        'HOLD_CREATED',
        `${cleanLabel} held ${uniqueSeatIds.join(', ')} for ${Math.round(numericTtl / 1000)}s ($${totalAmount})`
      );

      return {
        hold: {
          id: holdId,
          concertId,
          userId: cleanUserId,
          userLabel: cleanLabel,
          seatIds: uniqueSeatIds,
          totalAmount,
          status: 'ACTIVE',
          createdAt,
          expiresAt,
          ttlMs: numericTtl,
        },
      };
    });

    if (result.conflictError) {
      throw new BookingError(
        409,
        'SEAT_CONFLICT',
        `Seat(s) ${result.conflictError.map((c) => c.seatId).join(', ')} are no longer available.`,
        { conflicts: result.conflictError }
      );
    }

    this._emitChange(concertId, 'hold_created', { hold: result.hold });
    return result.hold;
  }

  releaseHold({ holdId, userId }) {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    const released = this._runInTx(() => {
      const hold = this.db.prepare('SELECT * FROM holds WHERE id = ?').get(holdId);
      if (!hold) {
        throw new BookingError(404, 'HOLD_NOT_FOUND', 'Hold not found.');
      }
      this._sweepExpiredInTx(hold.concert_id);

      const refreshed = this.db.prepare('SELECT * FROM holds WHERE id = ?').get(holdId);
      if (cleanUserId && refreshed.user_id !== cleanUserId) {
        throw new BookingError(403, 'HOLD_FORBIDDEN', 'You cannot release another buyer’s hold.');
      }
      if (refreshed.status !== 'ACTIVE') {
        throw new BookingError(409, 'HOLD_NOT_ACTIVE', `Hold is already ${refreshed.status}.`, {
          status: refreshed.status,
        });
      }

      this.db.prepare("UPDATE holds SET status = 'RELEASED' WHERE id = ?").run(holdId);
      const seatIds = JSON.parse(refreshed.seat_ids_json);
      const clearSeat = this.db.prepare(
        `UPDATE seats
         SET status = 'AVAILABLE', hold_id = NULL, held_by = NULL, held_by_user_id = NULL, hold_expires_at = NULL
         WHERE concert_id = ? AND seat_id = ? AND status = 'HELD' AND hold_id = ?`
      );
      for (const seatId of seatIds) {
        clearSeat.run(refreshed.concert_id, seatId, holdId);
      }

      this._recordAudit(
        refreshed.concert_id,
        'HOLD_RELEASED',
        `${refreshed.user_label} released ${seatIds.join(', ')} back to sale`
      );

      return this._mapHoldRow({ ...refreshed, status: 'RELEASED' });
    });

    this._emitChange(released.concertId, 'hold_released', { holdId: released.id });
    return released;
  }

  payHold({ holdId, userId, idempotencyKey, paymentMethod = 'card', simulateOutcome = 'success' }) {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    const cleanKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';

    if (!cleanUserId) {
      throw new BookingError(401, 'AUTH_REQUIRED', 'Sign in with your Gmail account to pay.');
    }
    if (!cleanKey) {
      throw new BookingError(400, 'MISSING_IDEMPOTENCY_KEY', 'idempotencyKey is required for safe payment.');
    }

    const fingerprint = `${holdId}:${cleanUserId}:${paymentMethod}:${simulateOutcome}`;

    const outcome = this._runInTx(() => {
      const cached = this.db
        .prepare('SELECT * FROM idempotency_keys WHERE key = ?')
        .get(cleanKey);

      if (cached) {
        if (cached.fingerprint !== fingerprint) {
          throw new BookingError(
            422,
            'IDEMPOTENCY_CONFLICT',
            'This idempotencyKey was already used for a different payment request.',
            { charged: false }
          );
        }
        const parsed = JSON.parse(cached.response_json);
        const holdForAudit = this.db.prepare('SELECT concert_id, user_label FROM holds WHERE id = ?').get(holdId);
        if (holdForAudit) {
          this._recordAudit(
            holdForAudit.concert_id,
            'PAYMENT_IDEMPOTENT_REPLAY',
            `Idempotent replay for ${holdForAudit.user_label} (key ${cleanKey.slice(0, 10)}) — prevented double charge`
          );
        }
        if (cached.status_code >= 400) {
          return {
            throwErr: new BookingError(cached.status_code, parsed.error, parsed.message, {
              ...parsed.extra,
              idempotentReplay: true,
            }),
          };
        }
        return { receipt: { ...parsed, idempotentReplay: true }, concertId: parsed.concertId };
      }

      const holdRow = this.db.prepare('SELECT * FROM holds WHERE id = ?').get(holdId);
      if (!holdRow) {
        throw new BookingError(404, 'HOLD_NOT_FOUND', 'Hold not found. No charge was made.', {
          charged: false,
        });
      }

      this._sweepExpiredInTx(holdRow.concert_id);
      const hold = this.db.prepare('SELECT * FROM holds WHERE id = ?').get(holdId);

      if (hold.user_id !== cleanUserId) {
        throw new BookingError(
          403,
          'HOLD_FORBIDDEN',
          'This hold belongs to another buyer. No charge was made.',
          { charged: false }
        );
      }

      const seatIds = JSON.parse(hold.seat_ids_json);

      if (hold.status === 'EXPIRED') {
        this._recordAudit(
          hold.concert_id,
          'PAYMENT_REJECTED_EXPIRED',
          `Payment blocked for ${hold.user_label} on ${seatIds.join(', ')} — hold expired, $0 charged`
        );
        const errPayload = {
          error: 'HOLD_EXPIRED',
          message: 'Your seat hold expired before payment completed. You were NOT charged.',
          extra: { charged: false, holdStatus: 'EXPIRED' },
        };
        this.db
          .prepare(
            'INSERT INTO idempotency_keys (key, fingerprint, status_code, response_json, created_at) VALUES (?, ?, 410, ?, ?)'
          )
          .run(cleanKey, fingerprint, JSON.stringify(errPayload), this.now());

        return {
          throwErr: new BookingError(410, errPayload.error, errPayload.message, errPayload.extra),
        };
      }

      if (hold.status === 'PAID') {
        throw new BookingError(
          409,
          'HOLD_ALREADY_PAID',
          'This hold has already been paid with a different key.',
          { charged: false }
        );
      }

      if (hold.status !== 'ACTIVE') {
        throw new BookingError(
          409,
          'HOLD_NOT_ACTIVE',
          `Cannot pay for a ${hold.status} hold. No charge was made.`,
          { charged: false }
        );
      }

      const getSeat = this.db.prepare(
        'SELECT status, hold_id FROM seats WHERE concert_id = ? AND seat_id = ?'
      );
      for (const seatId of seatIds) {
        const seat = getSeat.get(hold.concert_id, seatId);
        if (!seat || seat.status !== 'HELD' || seat.hold_id !== hold.id) {
          throw new BookingError(
            409,
            'SEAT_OWNERSHIP_LOST',
            `Seat ${seatId} is no longer held by this reservation. No charge was made.`,
            { charged: false }
          );
        }
      }

      if (simulateOutcome === 'declined') {
        this._recordAudit(
          hold.concert_id,
          'PAYMENT_DECLINED',
          `Card declined for ${hold.user_label} on ${seatIds.join(', ')} — hold kept active so buyer can retry`
        );
        const errPayload = {
          error: 'PAYMENT_DECLINED',
          message: 'Card was declined. Your hold remains active until its timer expires.',
          extra: { charged: false, expiresAt: hold.expires_at },
        };
        this.db
          .prepare(
            'INSERT INTO idempotency_keys (key, fingerprint, status_code, response_json, created_at) VALUES (?, ?, 402, ?, ?)'
          )
          .run(cleanKey, fingerprint, JSON.stringify(errPayload), this.now());

        return {
          throwErr: new BookingError(402, errPayload.error, errPayload.message, errPayload.extra),
        };
      }

      const paidAt = this.now();
      const bookingId = `bk_${crypto.randomUUID().slice(0, 12)}`;

      this.db
        .prepare("UPDATE holds SET status = 'PAID', booking_id = ?, paid_at = ? WHERE id = ?")
        .run(bookingId, paidAt, hold.id);

      const sellSeat = this.db.prepare(
        `UPDATE seats
         SET status = 'SOLD', hold_id = NULL, held_by = NULL, held_by_user_id = NULL, hold_expires_at = NULL,
             booking_id = ?, sold_to = ?, sold_to_user_id = ?, sold_at = ?
         WHERE concert_id = ? AND seat_id = ?`
      );
      for (const seatId of seatIds) {
        sellSeat.run(bookingId, hold.user_label, hold.user_id, paidAt, hold.concert_id, seatId);
      }

      this.db
        .prepare(
          `INSERT INTO bookings (
            id, concert_id, hold_id, user_id, user_label, seat_ids_json, total_amount, payment_method, paid_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          bookingId,
          hold.concert_id,
          hold.id,
          hold.user_id,
          hold.user_label,
          JSON.stringify(seatIds),
          hold.total_amount,
          paymentMethod,
          paidAt
        );

      this._recordAudit(
        hold.concert_id,
        'PAYMENT_SUCCEEDED',
        `${hold.user_label} purchased ${seatIds.join(', ')} for $${hold.total_amount} (${bookingId})`
      );

      const receipt = {
        id: bookingId,
        bookingId,
        concertId: hold.concert_id,
        holdId: hold.id,
        userId: hold.user_id,
        userLabel: hold.user_label,
        seatIds,
        totalAmount: hold.total_amount,
        paymentMethod,
        paidAt,
        charged: true,
        idempotentReplay: false,
      };

      this.db
        .prepare(
          'INSERT INTO idempotency_keys (key, fingerprint, status_code, response_json, created_at) VALUES (?, ?, 201, ?, ?)'
        )
        .run(cleanKey, fingerprint, JSON.stringify(receipt), paidAt);

      return { receipt, concertId: hold.concert_id, changed: true };
    });

    if (outcome.throwErr) {
      throw outcome.throwErr;
    }

    if (outcome.changed) {
      this._emitChange(outcome.concertId, 'payment_succeeded', { booking: outcome.receipt });
    }
    return outcome.receipt;
  }

  getUserTickets(userId) {
    this.sweepExpired();
    const bookings = this.db
      .prepare(
        `SELECT b.*, c.title AS concert_title, c.venue AS concert_venue, c.date_label AS concert_date
         FROM bookings b
         JOIN concerts c ON c.id = b.concert_id
         WHERE b.user_id = ?
         ORDER BY b.paid_at DESC`
      )
      .all(userId);

    const activeHolds = this.db
      .prepare(
        `SELECT h.*, c.title AS concert_title, c.venue AS concert_venue, c.date_label AS concert_date
         FROM holds h
         JOIN concerts c ON c.id = h.concert_id
         WHERE h.user_id = ? AND h.status = 'ACTIVE'
         ORDER BY h.created_at DESC`
      )
      .all(userId);

    return {
      bookings: bookings.map((b) => ({
        id: b.id,
        concertId: b.concert_id,
        concertTitle: b.concert_title,
        concertVenue: b.concert_venue,
        concertDate: b.concert_date,
        seatIds: JSON.parse(b.seat_ids_json),
        totalAmount: b.total_amount,
        paymentMethod: b.payment_method,
        paidAt: b.paid_at,
      })),
      activeHolds: activeHolds.map((h) => ({
        ...this._mapHoldRow(h),
        concertTitle: h.concert_title,
        concertVenue: h.concert_venue,
        concertDate: h.concert_date,
      })),
    };
  }

  saveSupportMessage({ userId = null, name, email, topic, message }) {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanEmail = typeof email === 'string' ? email.trim() : '';
    const cleanTopic = typeof topic === 'string' && topic.trim() ? topic.trim() : 'General';
    const cleanMsg = typeof message === 'string' ? message.trim() : '';

    if (cleanName.length < 2) {
      throw new BookingError(400, 'INVALID_NAME', 'Name must be at least 2 characters.');
    }
    if (!cleanEmail.includes('@')) {
      throw new BookingError(400, 'INVALID_EMAIL', 'Please provide a valid email address.');
    }
    if (cleanMsg.length < 5) {
      throw new BookingError(400, 'INVALID_MESSAGE', 'Message must be at least 5 characters.');
    }

    const id = `sup_${crypto.randomUUID().slice(0, 12)}`;
    const createdAt = this.now();
    this.db
      .prepare(
        'INSERT INTO support_messages (id, user_id, name, email, topic, message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, userId, cleanName, cleanEmail, cleanTopic, cleanMsg, createdAt);

    return { id, name: cleanName, email: cleanEmail, topic: cleanTopic, message: cleanMsg, createdAt };
  }

  resetArena(concertId = DEFAULT_CONCERT_ID) {
    this._runInTx(() => {
      this._getConcertRow(concertId);
      this.db
        .prepare(
          `UPDATE seats
           SET status = 'AVAILABLE', hold_id = NULL, held_by = NULL, held_by_user_id = NULL,
               hold_expires_at = NULL, booking_id = NULL, sold_to = NULL, sold_to_user_id = NULL, sold_at = NULL
           WHERE concert_id = ?`
        )
        .run(concertId);
      this.db.prepare('DELETE FROM holds WHERE concert_id = ?').run(concertId);
      this.db.prepare('DELETE FROM bookings WHERE concert_id = ?').run(concertId);
      this.db.prepare('DELETE FROM audit_log WHERE concert_id = ?').run(concertId);
      this._recordAudit(concertId, 'ARENA_RESET', 'Concert seat inventory reset for fresh demo');
    });

    this._emitChange(concertId, 'arena_reset');
    return this.getSnapshot(concertId);
  }

  verifyInvariants(concertId = null) {
    const violations = [];
    const seatRows = concertId
      ? this.db.prepare('SELECT * FROM seats WHERE concert_id = ?').all(concertId)
      : this.db.prepare('SELECT * FROM seats').all();

    const activeHoldIds = new Set(
      this.db
        .prepare("SELECT id FROM holds WHERE status = 'ACTIVE'")
        .all()
        .map((h) => h.id)
    );

    for (const s of seatRows) {
      if (s.status === 'SOLD') {
        if (!s.booking_id || !s.sold_to_user_id) {
          violations.push(`Sold seat ${s.concert_id}:${s.seat_id} missing booking metadata`);
        }
        if (s.hold_id) {
          violations.push(`Sold seat ${s.concert_id}:${s.seat_id} still has hold_id`);
        }
      } else if (s.status === 'HELD') {
        if (!s.hold_id || !activeHoldIds.has(s.hold_id)) {
          violations.push(`Held seat ${s.concert_id}:${s.seat_id} references non-active hold ${s.hold_id}`);
        }
      } else if (s.status === 'AVAILABLE') {
        if (s.hold_id || s.booking_id) {
          violations.push(`Available seat ${s.concert_id}:${s.seat_id} has stale metadata`);
        }
      }
    }

    const bookingRows = concertId
      ? this.db.prepare('SELECT * FROM bookings WHERE concert_id = ?').all(concertId)
      : this.db.prepare('SELECT * FROM bookings').all();

    const seenSeats = new Set();
    for (const b of bookingRows) {
      const seatIds = JSON.parse(b.seat_ids_json);
      for (const sid of seatIds) {
        const key = `${b.concert_id}:${sid}`;
        if (seenSeats.has(key)) {
          violations.push(`Duplicate booking detected for ${key}`);
        }
        seenSeats.add(key);
      }
    }

    return { ok: violations.length === 0, violations };
  }
}

module.exports = {
  BookingEngine,
  BookingError,
  DEFAULT_CONCERT_ID,
  DEFAULT_HOLD_TTL_MS,
};
