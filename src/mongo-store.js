const crypto = require('node:crypto');
const { MongoClient } = require('mongodb');
const { DEFAULT_CONCERTS } = require('./db');
const { BookingError, DEFAULT_CONCERT_ID, DEFAULT_HOLD_TTL_MS } = require('./booking-engine');
const { SESSION_TTL_MS } = require('./auth-service');

const GMAIL_REGEX = /^[a-z0-9._%+-]+@gmail\.com$/i;
const MIN_HOLD_TTL_MS = 5_000;
const MAX_HOLD_TTL_MS = 600_000;
const MAX_SEATS_PER_HOLD = 8;

function sanitizeMongoUri(rawUri) {
  return String(rawUri || '').replace(
    /^(mongodb(?:\+srv)?:\/\/)<([^>]+)>:<([^>]+)>(@.+)$/i,
    '$1$2:$3$4'
  );
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (typeof storedHash !== 'string' || !storedHash.startsWith('scrypt:')) {
    return false;
  }
  const [, salt, hexHash] = storedHash.split(':');
  if (!salt || !hexHash) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hexHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

class MongoStore {
  constructor(options = {}) {
    this.uri = sanitizeMongoUri(options.uri || process.env.DATABASE_URL);
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null;
    this.client = new MongoClient(this.uri, {
      serverSelectionTimeoutMS: 10_000,
    });
    this.db = null;
    this.locks = new Map();
    this.knownConcerts = new Set();
    this.nextExpiryByConcert = new Map();
  }

  _withLock(key, fn) {
    const prev = this.locks.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.locks.set(key, tail);
    return next.finally(() => {
      if (this.locks.get(key) === tail) {
        this.locks.delete(key);
      }
    });
  }

  async connect() {
    await this.client.connect();
    this.db = this.client.db('stagelock');

    this.col = {
      users: this.db.collection('users'),
      sessions: this.db.collection('sessions'),
      concerts: this.db.collection('concerts'),
      seats: this.db.collection('seats'),
      holds: this.db.collection('holds'),
      bookings: this.db.collection('bookings'),
      idempotency: this.db.collection('idempotency_keys'),
      audit: this.db.collection('audit_log'),
      support: this.db.collection('support_messages'),
    };

    await Promise.all([
      this.col.users.createIndex({ email: 1 }, { unique: true }),
      this.col.sessions.createIndex({ token: 1 }, { unique: true }),
      this.col.concerts.createIndex({ id: 1 }, { unique: true }),
      this.col.seats.createIndex({ concertId: 1, seatId: 1 }, { unique: true }),
      this.col.seats.createIndex({ concertId: 1, status: 1 }),
      this.col.holds.createIndex({ id: 1 }, { unique: true }),
      this.col.holds.createIndex({ concertId: 1, status: 1, expiresAt: 1 }),
      this.col.bookings.createIndex({ id: 1 }, { unique: true }),
      this.col.bookings.createIndex({ userId: 1, paidAt: -1 }),
      this.col.idempotency.createIndex({ key: 1 }, { unique: true }),
      this.col.audit.createIndex({ concertId: 1, timestamp: -1 }),
    ]);

    await this._seedConcerts();
  }

  async close() {
    await this.client.close();
  }

  getDatabaseStatus() {
    let hostLabel = 'mongodb+srv';
    try {
      const parsed = new URL(this.uri.replace(/^mongodb\+srv:/, 'https:'));
      hostLabel = parsed.host;
    } catch {
      // Fallback
    }
    return {
      driver: 'mongodb-atlas',
      storagePath: `${hostLabel}/stagelock`,
      externalUrlConfigured: true,
    };
  }

  async _seedConcerts() {
    for (const concert of DEFAULT_CONCERTS) {
      this.knownConcerts.add(concert.id);
      await this.col.concerts.updateOne(
        { id: concert.id },
        {
          $setOnInsert: {
            id: concert.id,
            title: concert.title,
            artist: concert.artist,
            genre: concert.genre,
            city: concert.city,
            venue: concert.venue,
            dateLabel: concert.dateLabel,
            description: concert.description,
            accent: concert.accent,
            tiers: concert.tiers,
          },
        },
        { upsert: true }
      );

      const existingCount = await this.col.seats.countDocuments({ concertId: concert.id });
      if (existingCount === 0) {
        const docs = [];
        for (const tier of concert.tiers) {
          for (const row of tier.rows) {
            for (let num = 1; num <= tier.seatsPerRow; num += 1) {
              const seatId = `${tier.id}-${row}${num}`;
              docs.push({
                concertId: concert.id,
                seatId,
                tier: tier.id,
                tierLabel: tier.label,
                row,
                number: num,
                price: tier.price,
                status: 'AVAILABLE',
                holdId: null,
                heldBy: null,
                heldByUserId: null,
                holdExpiresAt: null,
                bookingId: null,
                soldTo: null,
                soldToUserId: null,
                soldAt: null,
              });
            }
          }
        }
        if (docs.length > 0) {
          await this.col.seats.insertMany(docs, { ordered: false }).catch(() => {});
        }
      }
    }
  }

  // ---- Auth Methods ----
  _normalizeGmail(email) {
    const clean = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!GMAIL_REGEX.test(clean)) {
      throw new BookingError(400, 'INVALID_GMAIL', 'Please enter a valid @gmail.com email address.');
    }
    return clean;
  }

  async _createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    const createdAt = this.now();
    const expiresAt = createdAt + SESSION_TTL_MS;
    await this.col.sessions.insertOne({ token, userId, createdAt, expiresAt });
    return { token, expiresAt };
  }

  async register({ name, email, password }) {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanName.length < 2) {
      throw new BookingError(400, 'INVALID_NAME', 'Full name must be at least 2 characters.');
    }
    const cleanEmail = this._normalizeGmail(email);
    if (typeof password !== 'string' || password.length < 6) {
      throw new BookingError(400, 'WEAK_PASSWORD', 'Password must be at least 6 characters.');
    }

    const existing = await this.col.users.findOne({ email: cleanEmail });
    if (existing) {
      throw new BookingError(
        409,
        'EMAIL_EXISTS',
        'An account with this Gmail address already exists. Please sign in.'
      );
    }

    const userId = `usr_${crypto.randomUUID().slice(0, 12)}`;
    const createdAt = this.now();
    await this.col.users.insertOne({
      id: userId,
      name: cleanName,
      email: cleanEmail,
      passwordHash: hashPassword(password),
      createdAt,
    });

    const session = await this._createSession(userId);
    return {
      user: { id: userId, name: cleanName, email: cleanEmail, createdAt },
      session,
    };
  }

  async login({ email, password }) {
    const cleanEmail = this._normalizeGmail(email);
    if (typeof password !== 'string' || password.length === 0) {
      throw new BookingError(400, 'MISSING_PASSWORD', 'Password is required.');
    }

    const userDoc = await this.col.users.findOne({ email: cleanEmail });
    if (!userDoc || !verifyPassword(password, userDoc.passwordHash)) {
      throw new BookingError(401, 'INVALID_CREDENTIALS', 'Invalid Gmail address or password.');
    }

    const session = await this._createSession(userDoc.id);
    return {
      user: {
        id: userDoc.id,
        name: userDoc.name,
        email: userDoc.email,
        createdAt: userDoc.createdAt,
      },
      session,
    };
  }

  async getUserByToken(token) {
    if (!token || typeof token !== 'string') return null;
    const session = await this.col.sessions.findOne({ token });
    if (!session) return null;
    if (session.expiresAt <= this.now()) {
      await this.col.sessions.deleteOne({ token });
      return null;
    }
    const userDoc = await this.col.users.findOne({ id: session.userId });
    if (!userDoc) return null;
    return {
      id: userDoc.id,
      name: userDoc.name,
      email: userDoc.email,
      createdAt: userDoc.createdAt,
    };
  }

  async logout(token) {
    if (!token) return;
    await this.col.sessions.deleteOne({ token });
  }

  // ---- Booking Methods ----
  async _recordAudit(concertId, type, summary) {
    await this.col.audit.insertOne({
      id: crypto.randomUUID(),
      concertId,
      timestamp: this.now(),
      type,
      summary,
    });
  }

  async _emitChange(concertId, reason, extra = {}) {
    if (this.onChange) {
      const snapshot = await this.getSnapshot(concertId);
      this.onChange({
        concertId,
        reason,
        timestamp: this.now(),
        ...extra,
        snapshot,
      });
    }
  }

  async _sweepExpiredUnlocked(concertId = null) {
    const now = this.now();
    if (concertId) {
      const nextExp = this.nextExpiryByConcert.get(concertId);
      if (nextExp !== undefined && now < nextExp) {
        return [];
      }
    }
    const filter = concertId
      ? { concertId, status: 'ACTIVE', expiresAt: { $lte: now } }
      : { status: 'ACTIVE', expiresAt: { $lte: now } };

    const expiredHolds = await this.col.holds.find(filter).toArray();
    if (concertId) {
      const soonest = await this.col.holds
        .find({ concertId, status: 'ACTIVE' })
        .sort({ expiresAt: 1 })
        .limit(1)
        .toArray();
      this.nextExpiryByConcert.set(
        concertId,
        soonest.length > 0 ? soonest[0].expiresAt : Infinity
      );
    }
    if (expiredHolds.length === 0) return [];

    const changedConcerts = new Set();
    for (const hold of expiredHolds) {
      const res = await this.col.holds.updateOne(
        { id: hold.id, status: 'ACTIVE' },
        { $set: { status: 'EXPIRED', expiredAt: now } }
      );
      if (res.modifiedCount === 1) {
        await this.col.seats.updateMany(
          { concertId: hold.concertId, seatId: { $in: hold.seatIds }, status: 'HELD', holdId: hold.id },
          {
            $set: {
              status: 'AVAILABLE',
              holdId: null,
              heldBy: null,
              heldByUserId: null,
              holdExpiresAt: null,
            },
          }
        );
        await this._recordAudit(
          hold.concertId,
          'HOLD_EXPIRED',
          `Hold ${hold.id.slice(0, 8)} expired — ${hold.seatIds.join(', ')} returned to sale`
        );
        changedConcerts.add(hold.concertId);
      }
    }

    return Array.from(changedConcerts);
  }

  async sweepExpired(concertId = null) {
    const changed = await this._sweepExpiredUnlocked(concertId);
    if (changed.length > 0 && this.onChange) {
      for (const cid of changed) {
        await this._emitChange(cid, 'holds_expired');
      }
    }
    return changed;
  }

  async listConcerts() {
    await this.sweepExpired();
    const concerts = await this.col.concerts.find({}).toArray();
    const agg = await this.col.seats
      .aggregate([
        {
          $group: {
            _id: '$concertId',
            total: { $sum: 1 },
            available: { $sum: { $cond: [{ $eq: ['$status', 'AVAILABLE'] }, 1, 0] } },
            held: { $sum: { $cond: [{ $eq: ['$status', 'HELD'] }, 1, 0] } },
            sold: { $sum: { $cond: [{ $eq: ['$status', 'SOLD'] }, 1, 0] } },
            minPrice: { $min: '$price' },
            maxPrice: { $max: '$price' },
          },
        },
      ])
      .toArray();

    const byConcert = new Map(agg.map((a) => [a._id, a]));
    return concerts.map((c) => {
      const s = byConcert.get(c.id) || {
        total: 0,
        available: 0,
        held: 0,
        sold: 0,
        minPrice: 0,
        maxPrice: 0,
      };
      return {
        id: c.id,
        title: c.title,
        artist: c.artist,
        genre: c.genre,
        city: c.city,
        venue: c.venue,
        dateLabel: c.dateLabel,
        description: c.description,
        accent: c.accent,
        tiers: c.tiers,
        counts: {
          total: s.total,
          available: s.available,
          held: s.held,
          sold: s.sold,
          minPrice: s.minPrice,
          maxPrice: s.maxPrice,
        },
      };
    });
  }

  async getSnapshot(concertId = DEFAULT_CONCERT_ID) {
    await this._sweepExpiredUnlocked(concertId);
    const concert = await this.col.concerts.findOne({ id: concertId });
    if (!concert) {
      throw new BookingError(404, 'CONCERT_NOT_FOUND', `Concert "${concertId}" was not found.`);
    }

    const seatDocs = await this.col.seats.find({ concertId }).toArray();
    const tierOrder = { VIP: 0, GOLD: 1, SILVER: 2, BRONZE: 3 };
    const seats = seatDocs
      .map((s) => ({
        id: s.seatId,
        concertId: s.concertId,
        tier: s.tier,
        tierLabel: s.tierLabel,
        row: s.row,
        number: s.number,
        price: s.price,
        status: s.status,
        holdId: s.holdId,
        heldBy: s.heldBy,
        heldByUserId: s.heldByUserId,
        holdExpiresAt: s.holdExpiresAt,
        bookingId: s.bookingId,
        soldTo: s.soldTo,
        soldToUserId: s.soldToUserId,
        soldAt: s.soldAt,
      }))
      .sort((a, b) => {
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

    const activeHolds = await this.col.holds
      .find({ concertId, status: 'ACTIVE' })
      .toArray();
    const auditLog = await this.col.audit
      .find({ concertId })
      .sort({ timestamp: -1 })
      .limit(35)
      .toArray();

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
        dateLabel: concert.dateLabel,
        description: concert.description,
        accent: concert.accent,
      },
      tiers: concert.tiers,
      counts,
      seats,
      activeHolds: activeHolds.map((h) => ({
        id: h.id,
        concertId: h.concertId,
        userId: h.userId,
        userLabel: h.userLabel,
        seatIds: h.seatIds,
        totalAmount: h.totalAmount,
        status: h.status,
        createdAt: h.createdAt,
        expiresAt: h.expiresAt,
        ttlMs: h.ttlMs,
      })),
      auditLog: auditLog.map((a) => ({
        id: a.id,
        timestamp: a.timestamp,
        type: a.type,
        summary: a.summary,
      })),
    };
  }

  async createHold({
    concertId = DEFAULT_CONCERT_ID,
    seatIds,
    userId,
    userLabel,
    ttlMs = DEFAULT_HOLD_TTL_MS,
    recordConflictAudit = true,
  }) {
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

    if (!this.knownConcerts.has(concertId)) {
      const concert = await this.col.concerts.findOne({ id: concertId });
      if (!concert) {
        throw new BookingError(404, 'CONCERT_NOT_FOUND', `Concert "${concertId}" was not found.`);
      }
      this.knownConcerts.add(concertId);
    }

    await this._sweepExpiredUnlocked(concertId);

    // Fast truly-parallel MongoDB atomic single-seat CAS (findOneAndUpdate)
    if (uniqueSeatIds.length === 1) {
      const targetSeatId = uniqueSeatIds[0];
      const createdAt = this.now();
      const expiresAt = createdAt + numericTtl;
      const holdId = `hold_${crypto.randomUUID().slice(0, 12)}`;

      const updatedSeat = await this.col.seats.findOneAndUpdate(
        { concertId, seatId: targetSeatId, status: 'AVAILABLE' },
        {
          $set: {
            status: 'HELD',
            holdId,
            heldBy: cleanLabel,
            heldByUserId: cleanUserId,
            holdExpiresAt: expiresAt,
          },
        },
        { returnDocument: 'after' }
      );

      if (!updatedSeat) {
        const currentSeat = await this.col.seats.findOne({ concertId, seatId: targetSeatId });
        if (!currentSeat) {
          throw new BookingError(404, 'SEAT_NOT_FOUND', `Unknown seat(s): ${targetSeatId}`, {
            missing: [targetSeatId],
          });
        }
        if (recordConflictAudit) {
          await this._recordAudit(
            concertId,
            'HOLD_CONFLICT',
            `${cleanLabel} blocked on ${targetSeatId} (${currentSeat.status})`
          );
        }
        throw new BookingError(
          409,
          'SEAT_CONFLICT',
          `Seat(s) ${targetSeatId} are no longer available.`,
          {
            conflicts: [
              {
                seatId: currentSeat.seatId,
                status: currentSeat.status,
                heldBy: currentSeat.heldBy,
                soldTo: currentSeat.soldTo,
                holdExpiresAt: currentSeat.holdExpiresAt,
              },
            ],
          }
        );
      }

      const holdDoc = {
        id: holdId,
        concertId,
        userId: cleanUserId,
        userLabel: cleanLabel,
        seatIds: [targetSeatId],
        totalAmount: updatedSeat.price,
        status: 'ACTIVE',
        createdAt,
        expiresAt,
        ttlMs: numericTtl,
      };
      await this.col.holds.insertOne(holdDoc);
      const prevExp = this.nextExpiryByConcert.get(concertId) ?? Infinity;
      this.nextExpiryByConcert.set(concertId, Math.min(prevExp, expiresAt));
      await this._recordAudit(
        concertId,
        'HOLD_CREATED',
        `${cleanLabel} held ${targetSeatId} for ${Math.round(numericTtl / 1000)}s ($${updatedSeat.price})`
      );
      await this._emitChange(concertId, 'hold_created', { hold: holdDoc });
      return holdDoc;
    }

    const hold = await this._withLock(`concert:${concertId}`, async () => {
      await this._sweepExpiredUnlocked(concertId);

      const requestedDocs = await this.col.seats
        .find({ concertId, seatId: { $in: uniqueSeatIds } })
        .toArray();
      const byId = new Map(requestedDocs.map((d) => [d.seatId, d]));

      const missing = [];
      const conflicts = [];
      let totalAmount = 0;

      for (const seatId of uniqueSeatIds) {
        const seat = byId.get(seatId);
        if (!seat) {
          missing.push(seatId);
          continue;
        }
        if (seat.status !== 'AVAILABLE') {
          conflicts.push({
            seatId: seat.seatId,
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
        if (recordConflictAudit) {
          await this._recordAudit(
            concertId,
            'HOLD_CONFLICT',
            `${cleanLabel} blocked on ${conflicts.map((c) => c.seatId).join(', ')} (${conflicts[0].status})`
          );
        }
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

      const updateRes = await this.col.seats.updateMany(
        { concertId, seatId: { $in: uniqueSeatIds }, status: 'AVAILABLE' },
        {
          $set: {
            status: 'HELD',
            holdId,
            heldBy: cleanLabel,
            heldByUserId: cleanUserId,
            holdExpiresAt: expiresAt,
          },
        }
      );

      if (updateRes.modifiedCount !== uniqueSeatIds.length) {
        await this.col.seats.updateMany(
          { concertId, holdId },
          {
            $set: {
              status: 'AVAILABLE',
              holdId: null,
              heldBy: null,
              heldByUserId: null,
              holdExpiresAt: null,
            },
          }
        );
        throw new BookingError(409, 'SEAT_CONFLICT', 'Selected seat(s) were claimed concurrently.');
      }

      const holdDoc = {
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
      };
      await this.col.holds.insertOne(holdDoc);
      const prevExp = this.nextExpiryByConcert.get(concertId) ?? Infinity;
      this.nextExpiryByConcert.set(concertId, Math.min(prevExp, expiresAt));
      await this._recordAudit(
        concertId,
        'HOLD_CREATED',
        `${cleanLabel} held ${uniqueSeatIds.join(', ')} for ${Math.round(numericTtl / 1000)}s ($${totalAmount})`
      );

      return holdDoc;
    });

    await this._emitChange(concertId, 'hold_created', { hold });
    return hold;
  }

  async releaseHold({ holdId, userId }) {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    const existingHold = await this.col.holds.findOne({ id: holdId });
    if (!existingHold) {
      throw new BookingError(404, 'HOLD_NOT_FOUND', 'Hold not found.');
    }

    const released = await this._withLock(`concert:${existingHold.concertId}`, async () => {
      await this._sweepExpiredUnlocked(existingHold.concertId);
      const hold = await this.col.holds.findOne({ id: holdId });
      if (cleanUserId && hold.userId !== cleanUserId) {
        throw new BookingError(403, 'HOLD_FORBIDDEN', 'You cannot release another buyer’s hold.');
      }
      if (hold.status !== 'ACTIVE') {
        throw new BookingError(409, 'HOLD_NOT_ACTIVE', `Hold is already ${hold.status}.`, {
          status: hold.status,
        });
      }

      await this.col.holds.updateOne({ id: holdId }, { $set: { status: 'RELEASED' } });
      await this.col.seats.updateMany(
        { concertId: hold.concertId, seatId: { $in: hold.seatIds }, status: 'HELD', holdId },
        {
          $set: {
            status: 'AVAILABLE',
            holdId: null,
            heldBy: null,
            heldByUserId: null,
            holdExpiresAt: null,
          },
        }
      );
      await this._recordAudit(
        hold.concertId,
        'HOLD_RELEASED',
        `${hold.userLabel} released ${hold.seatIds.join(', ')} back to sale`
      );
      return { ...hold, status: 'RELEASED' };
    });

    await this._emitChange(released.concertId, 'hold_released', { holdId: released.id });
    return released;
  }

  async payHold({ holdId, userId, idempotencyKey, paymentMethod = 'card', simulateOutcome = 'success' }) {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    const cleanKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';

    if (!cleanUserId) {
      throw new BookingError(401, 'AUTH_REQUIRED', 'Sign in with your Gmail account to pay.');
    }
    if (!cleanKey) {
      throw new BookingError(400, 'MISSING_IDEMPOTENCY_KEY', 'idempotencyKey is required for safe payment.');
    }

    const fingerprint = `${holdId}:${cleanUserId}:${paymentMethod}:${simulateOutcome}`;
    const cached = await this.col.idempotency.findOne({ key: cleanKey });
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        throw new BookingError(
          422,
          'IDEMPOTENCY_CONFLICT',
          'This idempotencyKey was already used for a different payment request.',
          { charged: false }
        );
      }
      if (cached.statusCode >= 400) {
        throw new BookingError(
          cached.statusCode,
          cached.response.error,
          cached.response.message,
          { ...cached.response.extra, idempotentReplay: true }
        );
      }
      await this._recordAudit(
        cached.response.concertId,
        'PAYMENT_IDEMPOTENT_REPLAY',
        `Idempotent replay for ${cached.response.userLabel} (key ${cleanKey.slice(0, 10)}) — prevented double charge`
      );
      return { ...cached.response, idempotentReplay: true };
    }

    const initialHold = await this.col.holds.findOne({ id: holdId });
    if (!initialHold) {
      throw new BookingError(404, 'HOLD_NOT_FOUND', 'Hold not found. No charge was made.', {
        charged: false,
      });
    }

    const receipt = await this._withLock(`concert:${initialHold.concertId}`, async () => {
      await this._sweepExpiredUnlocked(initialHold.concertId);
      const hold = await this.col.holds.findOne({ id: holdId });

      if (hold.userId !== cleanUserId) {
        throw new BookingError(
          403,
          'HOLD_FORBIDDEN',
          'This hold belongs to another buyer. No charge was made.',
          { charged: false }
        );
      }

      if (hold.status === 'EXPIRED') {
        await this._recordAudit(
          hold.concertId,
          'PAYMENT_REJECTED_EXPIRED',
          `Payment blocked for ${hold.userLabel} on ${hold.seatIds.join(', ')} — hold expired, $0 charged`
        );
        const errPayload = {
          error: 'HOLD_EXPIRED',
          message: 'Your seat hold expired before payment completed. You were NOT charged.',
          extra: { charged: false, holdStatus: 'EXPIRED' },
        };
        await this.col.idempotency.insertOne({
          key: cleanKey,
          fingerprint,
          statusCode: 410,
          response: errPayload,
          createdAt: this.now(),
        });
        throw new BookingError(410, errPayload.error, errPayload.message, errPayload.extra);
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

      if (simulateOutcome === 'declined') {
        await this._recordAudit(
          hold.concertId,
          'PAYMENT_DECLINED',
          `Card declined for ${hold.userLabel} on ${hold.seatIds.join(', ')} — hold kept active so buyer can retry`
        );
        const errPayload = {
          error: 'PAYMENT_DECLINED',
          message: 'Card was declined. Your hold remains active until its timer expires.',
          extra: { charged: false, expiresAt: hold.expiresAt },
        };
        await this.col.idempotency.insertOne({
          key: cleanKey,
          fingerprint,
          statusCode: 402,
          response: errPayload,
          createdAt: this.now(),
        });
        throw new BookingError(402, errPayload.error, errPayload.message, errPayload.extra);
      }

      const paidAt = this.now();
      const bookingId = `bk_${crypto.randomUUID().slice(0, 12)}`;

      const sellRes = await this.col.seats.updateMany(
        { concertId: hold.concertId, seatId: { $in: hold.seatIds }, status: 'HELD', holdId: hold.id },
        {
          $set: {
            status: 'SOLD',
            holdId: null,
            heldBy: null,
            heldByUserId: null,
            holdExpiresAt: null,
            bookingId,
            soldTo: hold.userLabel,
            soldToUserId: hold.userId,
            soldAt: paidAt,
          },
        }
      );

      if (sellRes.modifiedCount !== hold.seatIds.length) {
        throw new BookingError(
          409,
          'SEAT_OWNERSHIP_LOST',
          'Seat ownership was lost before capture. No charge was made.',
          { charged: false }
        );
      }

      await this.col.holds.updateOne(
        { id: hold.id },
        { $set: { status: 'PAID', bookingId, paidAt } }
      );

      const receiptDoc = {
        id: bookingId,
        bookingId,
        concertId: hold.concertId,
        holdId: hold.id,
        userId: hold.userId,
        userLabel: hold.userLabel,
        seatIds: hold.seatIds,
        totalAmount: hold.totalAmount,
        paymentMethod,
        paidAt,
        charged: true,
        idempotentReplay: false,
      };

      await this.col.bookings.insertOne(receiptDoc);
      await this._recordAudit(
        hold.concertId,
        'PAYMENT_SUCCEEDED',
        `${hold.userLabel} purchased ${hold.seatIds.join(', ')} for $${hold.totalAmount} (${bookingId})`
      );

      await this.col.idempotency.insertOne({
        key: cleanKey,
        fingerprint,
        statusCode: 201,
        response: receiptDoc,
        createdAt: paidAt,
      });

      return receiptDoc;
    });

    await this._emitChange(receipt.concertId, 'payment_succeeded', { booking: receipt });
    return receipt;
  }

  async getUserTickets(userId) {
    await this.sweepExpired();
    const concerts = await this.col.concerts.find({}).toArray();
    const byConcert = new Map(concerts.map((c) => [c.id, c]));

    const bookings = await this.col.bookings
      .find({ userId })
      .sort({ paidAt: -1 })
      .toArray();
    const activeHolds = await this.col.holds
      .find({ userId, status: 'ACTIVE' })
      .sort({ createdAt: -1 })
      .toArray();

    return {
      bookings: bookings.map((b) => {
        const c = byConcert.get(b.concertId) || {};
        return {
          id: b.id,
          concertId: b.concertId,
          concertTitle: c.title || b.concertId,
          concertVenue: c.venue || '',
          concertDate: c.dateLabel || '',
          seatIds: b.seatIds,
          totalAmount: b.totalAmount,
          paymentMethod: b.paymentMethod,
          paidAt: b.paidAt,
        };
      }),
      activeHolds: activeHolds.map((h) => {
        const c = byConcert.get(h.concertId) || {};
        return {
          id: h.id,
          concertId: h.concertId,
          concertTitle: c.title || h.concertId,
          concertVenue: c.venue || '',
          concertDate: c.dateLabel || '',
          seatIds: h.seatIds,
          totalAmount: h.totalAmount,
          status: h.status,
          expiresAt: h.expiresAt,
          ttlMs: h.ttlMs,
        };
      }),
    };
  }

  async saveSupportMessage({ userId = null, name, email, topic, message }) {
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

    const doc = {
      id: `sup_${crypto.randomUUID().slice(0, 12)}`,
      userId,
      name: cleanName,
      email: cleanEmail,
      topic: cleanTopic,
      message: cleanMsg,
      createdAt: this.now(),
    };
    await this.col.support.insertOne(doc);
    return doc;
  }

  async resetArena(concertId = DEFAULT_CONCERT_ID) {
    await this._withLock(`concert:${concertId}`, async () => {
      const concert = await this.col.concerts.findOne({ id: concertId });
      if (!concert) {
        throw new BookingError(404, 'CONCERT_NOT_FOUND', `Concert "${concertId}" was not found.`);
      }
      await this.col.seats.updateMany(
        { concertId },
        {
          $set: {
            status: 'AVAILABLE',
            holdId: null,
            heldBy: null,
            heldByUserId: null,
            holdExpiresAt: null,
            bookingId: null,
            soldTo: null,
            soldToUserId: null,
            soldAt: null,
          },
        }
      );
      await this.col.holds.deleteMany({ concertId });
      await this.col.bookings.deleteMany({ concertId });
      await this.col.audit.deleteMany({ concertId });
      this.nextExpiryByConcert.set(concertId, Infinity);
      await this._recordAudit(concertId, 'ARENA_RESET', 'Concert seat inventory reset for fresh demo');
    });

    await this._emitChange(concertId, 'arena_reset');
    return this.getSnapshot(concertId);
  }

  async verifyInvariants(concertId = null) {
    const violations = [];
    const seatFilter = concertId ? { concertId } : {};
    const seats = await this.col.seats.find(seatFilter).toArray();
    const activeHolds = await this.col.holds.find({ status: 'ACTIVE' }).toArray();
    const activeHoldIds = new Set(activeHolds.map((h) => h.id));

    for (const s of seats) {
      if (s.status === 'SOLD') {
        if (!s.bookingId || !s.soldToUserId) {
          violations.push(`Sold seat ${s.concertId}:${s.seatId} missing booking metadata`);
        }
        if (s.holdId) {
          violations.push(`Sold seat ${s.concertId}:${s.seatId} still has holdId`);
        }
      } else if (s.status === 'HELD') {
        if (!s.holdId || !activeHoldIds.has(s.holdId)) {
          violations.push(`Held seat ${s.concertId}:${s.seatId} references non-active hold ${s.holdId}`);
        }
      } else if (s.status === 'AVAILABLE') {
        if (s.holdId || s.bookingId) {
          violations.push(`Available seat ${s.concertId}:${s.seatId} has stale metadata`);
        }
      }
    }

    const bookings = await this.col.bookings.find(seatFilter).toArray();
    const seen = new Set();
    for (const b of bookings) {
      for (const sid of b.seatIds) {
        const key = `${b.concertId}:${sid}`;
        if (seen.has(key)) violations.push(`Duplicate booking detected for ${key}`);
        seen.add(key);
      }
    }

    return { ok: violations.length === 0, violations };
  }
}

module.exports = { MongoStore, sanitizeMongoUri };
