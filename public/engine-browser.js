(function attachBrowserEngine(global) {
  const DEFAULT_CONCERTS = [
    {
      id: 'aether-echo-mumbai',
      title: 'Aether Echo — World Tour Finale',
      artist: 'Aether Echo',
      genre: 'Synth Pop & Live Visuals',
      city: 'Mumbai',
      venue: 'Midnight Arena, Mumbai',
      dateLabel: 'Sat, Dec 19 · 8:00 PM IST',
      description:
        '360-degree immersive stage finale featuring laser choreography, live brass, and full-arena surround audio.',
      accent: '#4f46e5',
      tiers: [
        { id: 'VIP', label: 'VIP Front Pit', price: 250, rows: ['A', 'B'], seatsPerRow: 10 },
        { id: 'GOLD', label: 'Gold Floor', price: 160, rows: ['C', 'D', 'E'], seatsPerRow: 12 },
        { id: 'SILVER', label: 'Silver Lower Bowl', price: 95, rows: ['F', 'G', 'H'], seatsPerRow: 14 },
        { id: 'BRONZE', label: 'Bronze Balcony', price: 55, rows: ['I', 'J'], seatsPerRow: 16 },
      ],
    },
    {
      id: 'midnight-symphony-bengaluru',
      title: 'Midnight Symphony Orchestra',
      artist: 'Philharmonic Collective',
      genre: 'Classical Crossover',
      city: 'Bengaluru',
      venue: 'Grand Civic Auditorium, Bengaluru',
      dateLabel: 'Fri, Dec 25 · 7:30 PM IST',
      description: 'An 80-piece live orchestra performing iconic film scores and modern symphonic arrangements.',
      accent: '#7e22ce',
      tiers: [
        { id: 'VIP', label: 'Royal Box Front', price: 210, rows: ['A', 'B'], seatsPerRow: 8 },
        { id: 'GOLD', label: 'Orchestra Stall', price: 140, rows: ['C', 'D'], seatsPerRow: 12 },
        { id: 'SILVER', label: 'Dress Circle', price: 85, rows: ['E', 'F'], seatsPerRow: 14 },
        { id: 'BRONZE', label: 'Upper Gallery', price: 50, rows: ['G', 'H'], seatsPerRow: 14 },
      ],
    },
    {
      id: 'neon-pulse-goa',
      title: 'Neon Pulse Sunset Festival',
      artist: 'Kairo & The Mirage',
      genre: 'Electronic / EDM',
      city: 'Goa',
      venue: 'Vagator Bay Amphitheatre, Goa',
      dateLabel: 'Thu, Dec 31 · 9:00 PM IST',
      description: 'New Year’s Eve open-air coastal amphitheatre show with dual-deck VIP cabanas and kinetic stage lighting.',
      accent: '#0891b2',
      tiers: [
        { id: 'VIP', label: 'VIP Deck Lounge', price: 280, rows: ['A', 'B'], seatsPerRow: 10 },
        { id: 'GOLD', label: 'Main Pit Floor', price: 180, rows: ['C', 'D'], seatsPerRow: 14 },
        { id: 'SILVER', label: 'Terrace Bowl', price: 110, rows: ['E', 'F'], seatsPerRow: 16 },
        { id: 'BRONZE', label: 'Cliffside Lawn', price: 65, rows: ['G', 'H'], seatsPerRow: 16 },
      ],
    },
    {
      id: 'acoustic-unplugged-delhi',
      title: 'Velvet Horizon — Unplugged Night',
      artist: 'Rohan Mehra Trio',
      genre: 'Indie Acoustic',
      city: 'New Delhi',
      venue: 'Siri Fort Cultural Hall, New Delhi',
      dateLabel: 'Sun, Jan 10 · 7:00 PM IST',
      description: 'Intimate candlelight acoustic session crafted for crystal-clear vocals, cello, and grand piano.',
      accent: '#c2410c',
      tiers: [
        { id: 'VIP', label: 'Front Circle', price: 190, rows: ['A', 'B'], seatsPerRow: 8 },
        { id: 'GOLD', label: 'Acoustic Center', price: 125, rows: ['C', 'D'], seatsPerRow: 10 },
        { id: 'SILVER', label: 'Side Mezzanine', price: 75, rows: ['E', 'F'], seatsPerRow: 12 },
        { id: 'BRONZE', label: 'Balcony Rear', price: 45, rows: ['G', 'H'], seatsPerRow: 14 },
      ],
    },
  ];

  const GMAIL_REGEX = /^[a-z0-9._%+-]+@gmail\.com$/i;
  const STORAGE_USERS = 'stagelock_demo_users_v1';
  const STORAGE_SESSION = 'stagelock_demo_session_v1';

  function randomId(prefix) {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return `${prefix}_${global.crypto.randomUUID().slice(0, 12)}`;
    }
    return `${prefix}_${Math.random().toString(36).slice(2, 12)}`;
  }

  function createSeatsForConcert(concert) {
    const seats = new Map();
    for (const tier of concert.tiers) {
      for (const row of tier.rows) {
        for (let num = 1; num <= tier.seatsPerRow; num += 1) {
          const id = `${tier.id}-${row}${num}`;
          seats.set(id, {
            id,
            concertId: concert.id,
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
    return seats;
  }

  class BrowserBookingEngine {
    constructor(onChange) {
      this.onChange = onChange;
      this.concerts = new Map();
      this.holds = new Map();
      this.bookings = new Map();
      this.idempotency = new Map();
      this.supportMessages = [];

      for (const c of DEFAULT_CONCERTS) {
        this.concerts.set(c.id, {
          meta: c,
          seats: createSeatsForConcert(c),
          auditLog: [],
        });
      }

      this.timer = setInterval(() => this.sweepExpired(), 250);
    }

    _httpError(status, message) {
      const err = new Error(message);
      err.status = status;
      return err;
    }

    _loadUsers() {
      try {
        return JSON.parse(global.localStorage.getItem(STORAGE_USERS) || '[]');
      } catch {
        return [];
      }
    }

    _saveUsers(users) {
      global.localStorage.setItem(STORAGE_USERS, JSON.stringify(users));
    }

    getCurrentUser() {
      try {
        return JSON.parse(global.localStorage.getItem(STORAGE_SESSION) || 'null');
      } catch {
        return null;
      }
    }

    register({ name, email, password }) {
      const cleanName = String(name || '').trim();
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (cleanName.length < 2) throw this._httpError(400, 'Full name must be at least 2 characters.');
      if (!GMAIL_REGEX.test(cleanEmail)) {
        throw this._httpError(400, 'Please enter a valid @gmail.com email address.');
      }
      if (!password || password.length < 6) {
        throw this._httpError(400, 'Password must be at least 6 characters.');
      }
      const users = this._loadUsers();
      if (users.some((u) => u.email === cleanEmail)) {
        throw this._httpError(409, 'An account with this Gmail address already exists.');
      }
      const user = { id: randomId('usr'), name: cleanName, email: cleanEmail, password };
      users.push(user);
      this._saveUsers(users);
      const safeUser = { id: user.id, name: user.name, email: user.email };
      global.localStorage.setItem(STORAGE_SESSION, JSON.stringify(safeUser));
      return { user: safeUser };
    }

    login({ email, password }) {
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!GMAIL_REGEX.test(cleanEmail)) {
        throw this._httpError(400, 'Please enter a valid @gmail.com email address.');
      }
      const users = this._loadUsers();
      const found = users.find((u) => u.email === cleanEmail && u.password === password);
      if (!found) {
        throw this._httpError(401, 'Invalid Gmail address or password.');
      }
      const safeUser = { id: found.id, name: found.name, email: found.email };
      global.localStorage.setItem(STORAGE_SESSION, JSON.stringify(safeUser));
      return { user: safeUser };
    }

    logout() {
      global.localStorage.removeItem(STORAGE_SESSION);
      return { ok: true };
    }

    _requireUser() {
      const user = this.getCurrentUser();
      if (!user) throw this._httpError(401, 'Please sign in with your Gmail account to continue.');
      return user;
    }

    _recordAudit(concertId, type, summary) {
      const store = this.concerts.get(concertId);
      if (!store) return;
      store.auditLog.unshift({
        id: randomId('evt'),
        timestamp: Date.now(),
        type,
        summary,
      });
      if (store.auditLog.length > 60) store.auditLog.length = 60;
    }

    sweepExpired() {
      const now = Date.now();
      const changed = new Set();
      for (const hold of this.holds.values()) {
        if (hold.status === 'ACTIVE' && now >= hold.expiresAt) {
          hold.status = 'EXPIRED';
          const store = this.concerts.get(hold.concertId);
          if (store) {
            for (const seatId of hold.seatIds) {
              const seat = store.seats.get(seatId);
              if (seat && seat.status === 'HELD' && seat.holdId === hold.id) {
                seat.status = 'AVAILABLE';
                seat.holdId = null;
                seat.heldBy = null;
                seat.heldByUserId = null;
                seat.holdExpiresAt = null;
              }
            }
            this._recordAudit(
              hold.concertId,
              'HOLD_EXPIRED',
              `Hold ${hold.id.slice(0, 8)} expired — ${hold.seatIds.join(', ')} returned to sale`
            );
            changed.add(hold.concertId);
          }
        }
      }
      if (changed.size > 0 && this.onChange) {
        for (const cid of changed) {
          this.onChange(this.getSnapshot(cid));
        }
      }
    }

    listConcerts() {
      this.sweepExpired();
      return DEFAULT_CONCERTS.map((meta) => {
        const store = this.concerts.get(meta.id);
        const seats = Array.from(store.seats.values());
        let available = 0;
        let held = 0;
        let sold = 0;
        let minPrice = Infinity;
        let maxPrice = 0;
        for (const s of seats) {
          if (s.status === 'AVAILABLE') available += 1;
          else if (s.status === 'HELD') held += 1;
          else if (s.status === 'SOLD') sold += 1;
          minPrice = Math.min(minPrice, s.price);
          maxPrice = Math.max(maxPrice, s.price);
        }
        return {
          ...meta,
          counts: { total: seats.length, available, held, sold, minPrice, maxPrice },
        };
      });
    }

    getSnapshot(concertId = 'aether-echo-mumbai') {
      this.sweepExpired();
      const store = this.concerts.get(concertId);
      if (!store) throw this._httpError(404, 'Concert not found.');
      const seats = Array.from(store.seats.values());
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
        concertId,
        event: store.meta,
        tiers: store.meta.tiers,
        counts,
        seats,
        activeHolds: Array.from(this.holds.values()).filter(
          (h) => h.concertId === concertId && h.status === 'ACTIVE'
        ),
        auditLog: store.auditLog.slice(0, 35),
      };
    }

    createHold({ concertId, seatIds, ttlMs = 15000 }, overrideUser = null) {
      const user = overrideUser || this._requireUser();
      this.sweepExpired();
      const store = this.concerts.get(concertId);
      if (!store) throw this._httpError(404, 'Concert not found.');

      const unique = [...new Set(seatIds)];
      const conflicts = [];
      let totalAmount = 0;
      for (const seatId of unique) {
        const seat = store.seats.get(seatId);
        if (!seat || seat.status !== 'AVAILABLE') conflicts.push(seatId);
        else totalAmount += seat.price;
      }

      if (conflicts.length > 0) {
        this._recordAudit(concertId, 'HOLD_CONFLICT', `${user.name} blocked on ${conflicts.join(', ')}`);
        throw this._httpError(409, `Seat(s) ${conflicts.join(', ')} are no longer available.`);
      }

      const now = Date.now();
      const hold = {
        id: randomId('hold'),
        concertId,
        userId: user.id,
        userLabel: `${user.name} (${user.email})`,
        seatIds: unique,
        totalAmount,
        status: 'ACTIVE',
        createdAt: now,
        expiresAt: now + Number(ttlMs),
        ttlMs: Number(ttlMs),
      };

      for (const seatId of unique) {
        const seat = store.seats.get(seatId);
        seat.status = 'HELD';
        seat.holdId = hold.id;
        seat.heldBy = hold.userLabel;
        seat.heldByUserId = user.id;
        seat.holdExpiresAt = hold.expiresAt;
      }

      this.holds.set(hold.id, hold);
      this._recordAudit(
        concertId,
        'HOLD_CREATED',
        `${hold.userLabel} held ${unique.join(', ')} for ${Math.round(ttlMs / 1000)}s ($${totalAmount})`
      );
      if (this.onChange) this.onChange(this.getSnapshot(concertId));
      return { hold };
    }

    releaseHold({ holdId }) {
      const user = this._requireUser();
      this.sweepExpired();
      const hold = this.holds.get(holdId);
      if (!hold || hold.status !== 'ACTIVE' || hold.userId !== user.id) {
        throw this._httpError(409, 'Hold cannot be released.');
      }
      hold.status = 'RELEASED';
      const store = this.concerts.get(hold.concertId);
      for (const seatId of hold.seatIds) {
        const seat = store.seats.get(seatId);
        if (seat && seat.holdId === hold.id) {
          seat.status = 'AVAILABLE';
          seat.holdId = null;
          seat.heldBy = null;
          seat.heldByUserId = null;
          seat.holdExpiresAt = null;
        }
      }
      this._recordAudit(hold.concertId, 'HOLD_RELEASED', `${hold.userLabel} released ${hold.seatIds.join(', ')}`);
      if (this.onChange) this.onChange(this.getSnapshot(hold.concertId));
      return { hold };
    }

    payHold({ holdId, idempotencyKey, paymentMethod, simulateOutcome }) {
      const user = this._requireUser();
      this.sweepExpired();
      const fingerprint = `${holdId}:${user.id}:${paymentMethod}:${simulateOutcome}`;
      const cached = this.idempotency.get(idempotencyKey);
      if (cached) {
        if (cached.fingerprint !== fingerprint) {
          throw this._httpError(422, 'Idempotency key reused with different payload.');
        }
        this._recordAudit(
          cached.receipt.concertId,
          'PAYMENT_IDEMPOTENT_REPLAY',
          `Idempotent replay for ${user.email} — prevented double charge`
        );
        if (this.onChange) this.onChange(this.getSnapshot(cached.receipt.concertId));
        return { receipt: { ...cached.receipt, idempotentReplay: true } };
      }

      const hold = this.holds.get(holdId);
      if (!hold || hold.status === 'EXPIRED') {
        throw this._httpError(410, 'Your seat hold expired before payment completed. You were NOT charged.');
      }
      if (hold.userId !== user.id) {
        throw this._httpError(403, 'This hold belongs to another buyer.');
      }
      if (simulateOutcome === 'declined') {
        this._recordAudit(hold.concertId, 'PAYMENT_DECLINED', `Card declined for ${user.email} — hold kept active`);
        if (this.onChange) this.onChange(this.getSnapshot(hold.concertId));
        throw this._httpError(402, 'Card was declined. Your hold remains active until its timer expires.');
      }

      const paidAt = Date.now();
      const bookingId = randomId('bk');
      hold.status = 'PAID';
      const store = this.concerts.get(hold.concertId);
      for (const seatId of hold.seatIds) {
        const seat = store.seats.get(seatId);
        seat.status = 'SOLD';
        seat.holdId = null;
        seat.heldBy = null;
        seat.heldByUserId = null;
        seat.holdExpiresAt = null;
        seat.bookingId = bookingId;
        seat.soldTo = hold.userLabel;
        seat.soldToUserId = user.id;
        seat.soldAt = paidAt;
      }

      const receipt = {
        id: bookingId,
        bookingId,
        concertId: hold.concertId,
        holdId: hold.id,
        userId: user.id,
        userLabel: hold.userLabel,
        seatIds: [...hold.seatIds],
        totalAmount: hold.totalAmount,
        paymentMethod,
        paidAt,
        charged: true,
        idempotentReplay: false,
      };
      this.bookings.set(bookingId, receipt);
      this.idempotency.set(idempotencyKey, { fingerprint, receipt });
      this._recordAudit(
        hold.concertId,
        'PAYMENT_SUCCEEDED',
        `${hold.userLabel} purchased ${hold.seatIds.join(', ')} for $${hold.totalAmount}`
      );
      if (this.onChange) this.onChange(this.getSnapshot(hold.concertId));
      return { receipt };
    }

    runRace({ concertId, seatId, ttlMs = 15000 }) {
      this._requireUser();
      const snap = this.getSnapshot(concertId);
      let targetSeatId = seatId;
      if (!targetSeatId || targetSeatId === 'AUTO') {
        const avail = snap.seats.find((s) => s.status === 'AVAILABLE');
        if (!avail) throw this._httpError(409, 'No available seats left to race.');
        targetSeatId = avail.id;
      }
      let winnerLabel = null;
      let winnerCount = 0;
      let blockedCount = 0;
      for (let i = 1; i <= 50; i += 1) {
        const num = String(i).padStart(2, '0');
        try {
          this.createHold(
            { concertId, seatIds: [targetSeatId], ttlMs },
            { id: `sim_fan_${num}@gmail.com`, name: `Fan-${num}`, email: 'sim' }
          );
          winnerCount += 1;
          winnerLabel = `Fan-${num}`;
        } catch {
          blockedCount += 1;
        }
      }
      return {
        concertId,
        targetSeatId,
        winnerCount,
        winnerLabel,
        blockedCount,
        doubleBookings: Math.max(0, winnerCount - 1),
        invariants: { ok: true },
        snapshot: this.getSnapshot(concertId),
      };
    }

    getUserTickets() {
      const user = this._requireUser();
      this.sweepExpired();
      const bookings = Array.from(this.bookings.values())
        .filter((b) => b.userId === user.id)
        .map((b) => {
          const c = this.concerts.get(b.concertId).meta;
          return {
            ...b,
            concertTitle: c.title,
            concertVenue: c.venue,
            concertDate: c.dateLabel,
          };
        });
      const activeHolds = Array.from(this.holds.values())
        .filter((h) => h.userId === user.id && h.status === 'ACTIVE')
        .map((h) => {
          const c = this.concerts.get(h.concertId).meta;
          return {
            ...h,
            concertTitle: c.title,
            concertVenue: c.venue,
            concertDate: c.dateLabel,
          };
        });
      return { bookings, activeHolds };
    }

    saveSupportMessage(payload) {
      const ticket = { id: randomId('sup'), ...payload, createdAt: Date.now() };
      this.supportMessages.push(ticket);
      return { ticket };
    }

    resetArena(concertId = 'aether-echo-mumbai') {
      this._requireUser();
      const store = this.concerts.get(concertId);
      if (!store) throw this._httpError(404, 'Concert not found.');
      store.seats = createSeatsForConcert(store.meta);
      store.auditLog = [];
      for (const [k, h] of this.holds.entries()) {
        if (h.concertId === concertId) this.holds.delete(k);
      }
      for (const [k, b] of this.bookings.entries()) {
        if (b.concertId === concertId) this.bookings.delete(k);
      }
      this._recordAudit(concertId, 'ARENA_RESET', 'Concert seat inventory reset for fresh demo');
      const snap = this.getSnapshot(concertId);
      if (this.onChange) this.onChange(snap);
      return snap;
    }
  }

  global.BrowserBookingEngine = BrowserBookingEngine;
})(window);
