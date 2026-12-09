
const test = require('node:test');
const assert = require('node:assert/strict');
const { BookingEngine, BookingError } = require('../src/booking-engine');
const { createAppServer } = require('../src/server');

test('holds seats atomically in SQLite and rejects partial multi-seat conflicts', () => {
  let clock = 1_000_000;
  const engine = new BookingEngine({ dbPath: ':memory:', now: () => clock });

  const hold1 = engine.createHold({
    concertId: 'aether-echo-mumbai',
    seatIds: ['VIP-A1', 'VIP-A2'],
    userId: 'usr_1',
    userLabel: 'Samarth (samarth@gmail.com)',
    ttlMs: 30_000,
  });
  assert.equal(hold1.seatIds.length, 2);
  assert.equal(hold1.totalAmount, 500);

  assert.throws(
    () =>
      engine.createHold({
        concertId: 'aether-echo-mumbai',
        seatIds: ['VIP-A2', 'VIP-A3'],
        userId: 'usr_2',
        userLabel: 'Alex (alex@gmail.com)',
        ttlMs: 30_000,
      }),
    (err) => err instanceof BookingError && err.status === 409 && err.code === 'SEAT_CONFLICT'
  );

  const snap = engine.getSnapshot('aether-echo-mumbai');
  const seatA3 = snap.seats.find((s) => s.id === 'VIP-A3');
  assert.equal(seatA3.status, 'AVAILABLE');
  assert.equal(engine.verifyInvariants().ok, true);
  engine.db.close();
});

test('hold expires automatically and returns seats back on sale', () => {
  let clock = 2_000_000;
  const engine = new BookingEngine({ dbPath: ':memory:', now: () => clock });

  const hold = engine.createHold({
    concertId: 'aether-echo-mumbai',
    seatIds: ['GOLD-C1'],
    userId: 'usr_1',
    userLabel: 'Priya (priya@gmail.com)',
    ttlMs: 15_000,
  });
  assert.equal(hold.expiresAt, 2_015_000);

  clock += 14_999;
  assert.equal(engine.getSnapshot('aether-echo-mumbai').counts.held, 1);

  clock += 1;
  const snap = engine.getSnapshot('aether-echo-mumbai');
  assert.equal(snap.counts.held, 0);
  assert.equal(snap.counts.available, 130);

  const hold2 = engine.createHold({
    concertId: 'aether-echo-mumbai',
    seatIds: ['GOLD-C1'],
    userId: 'usr_2',
    userLabel: 'Riya (riya@gmail.com)',
    ttlMs: 15_000,
  });
  assert.equal(hold2.userId, 'usr_2');
  assert.equal(engine.verifyInvariants().ok, true);
  engine.db.close();
});

test('payment after hold expiry is rejected with 410 and zero charge', () => {
  let clock = 3_000_000;
  const engine = new BookingEngine({ dbPath: ':memory:', now: () => clock });

  const hold = engine.createHold({
    concertId: 'aether-echo-mumbai',
    seatIds: ['VIP-A5'],
    userId: 'usr_1',
    userLabel: 'Samarth',
    ttlMs: 10_000,
  });

  clock += 10_500;

  assert.throws(
    () =>
      engine.payHold({
        holdId: hold.id,
        userId: 'usr_1',
        idempotencyKey: 'pay-expired-1',
      }),
    (err) =>
      err instanceof BookingError &&
      err.status === 410 &&
      err.code === 'HOLD_EXPIRED' &&
      err.extra.charged === false
  );

  const snap = engine.getSnapshot('aether-echo-mumbai');
  assert.equal(snap.counts.sold, 0);
  assert.equal(snap.counts.revenue, 0);
  assert.equal(snap.seats.find((s) => s.id === 'VIP-A5').status, 'AVAILABLE');
  assert.equal(engine.verifyInvariants().ok, true);
  engine.db.close();
});

test('idempotency key prevents double charging and card decline preserves hold', () => {
  let clock = 4_000_000;
  const engine = new BookingEngine({ dbPath: ':memory:', now: () => clock });

  const hold = engine.createHold({
    concertId: 'aether-echo-mumbai',
    seatIds: ['SILVER-F1', 'SILVER-F2'],
    userId: 'usr_1',
    userLabel: 'Alex',
    ttlMs: 60_000,
  });

  assert.throws(
    () =>
      engine.payHold({
        holdId: hold.id,
        userId: 'usr_1',
        idempotencyKey: 'idem-decline',
        simulateOutcome: 'declined',
      }),
    (err) => err instanceof BookingError && err.status === 402
  );

  const first = engine.payHold({
    holdId: hold.id,
    userId: 'usr_1',
    idempotencyKey: 'idem-alex-1',
    paymentMethod: 'upi',
  });
  assert.equal(first.charged, true);
  assert.equal(first.idempotentReplay, false);

  const retry = engine.payHold({
    holdId: hold.id,
    userId: 'usr_1',
    idempotencyKey: 'idem-alex-1',
    paymentMethod: 'upi',
  });
  assert.equal(retry.bookingId, first.bookingId);
  assert.equal(retry.idempotentReplay, true);
  assert.equal(engine.getSnapshot('aether-echo-mumbai').counts.revenue, 190);
  assert.equal(engine.verifyInvariants().ok, true);
  engine.db.close();
});

test('full-stack HTTP: Gmail auth, multi-concert isolation, tickets, support, and 100-request race', async () => {
  const { server, db } = createAppServer({
    dbPath: ':memory:',
    sweepIntervalMs: 50,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Unauthenticated hold is rejected
    const unauthHold = await fetch(`${baseUrl}/api/holds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ concertId: 'aether-echo-mumbai', seatIds: ['VIP-A1'] }),
    });
    assert.equal(unauthHold.status, 401);

    // 2. Non-Gmail registration is rejected
    const badEmail = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Samarth Patel',
        email: 'samarth@yahoo.com',
        password: 'password123',
      }),
    });
    assert.equal(badEmail.status, 400);

    // 3. Valid Gmail registration stores hashed password & returns session cookie
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Samarth Patel',
        email: 'Samarth.Tester@gmail.com',
        password: 'password123',
      }),
    });
    assert.equal(regRes.status, 201);
    const cookie = regRes.headers.get('set-cookie').split(';')[0];

    const storedUser = db.prepare('SELECT email, password_hash FROM users WHERE email = ?').get('samarth.tester@gmail.com');
    assert.ok(storedUser);
    assert.ok(storedUser.password_hash.startsWith('scrypt:'));
    assert.notEqual(storedUser.password_hash, 'password123');

    // 4. Register 2nd buyer for multi-user race
    const reg2 = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alex Rivera',
        email: 'alex.rivera@gmail.com',
        password: 'password123',
      }),
    });
    assert.equal(reg2.status, 201);
    const cookie2 = reg2.headers.get('set-cookie').split(';')[0];

    // 5. 100 simultaneous hold requests on VIP-A1 across authenticated users -> 1 winner, 99 conflicts
    const raceRequests = Array.from({ length: 100 }, (_, i) =>
      fetch(`${baseUrl}/api/holds`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: i % 2 === 0 ? cookie : cookie2,
        },
        body: JSON.stringify({
          concertId: 'aether-echo-mumbai',
          seatIds: ['VIP-A1'],
          ttlMs: 20_000,
        }),
      }).then(async (res) => ({ status: res.status, body: await res.json(), usedCookie: i % 2 === 0 ? cookie : cookie2 }))
    );

    const raceResults = await Promise.all(raceRequests);
    const created = raceResults.filter((r) => r.status === 201);
    const conflicts = raceResults.filter((r) => r.status === 409);
    assert.equal(created.length, 1);
    assert.equal(conflicts.length, 99);

    // Winner pays and sees booking in My Tickets
    const winnerHold = created[0].body.hold;
    const winnerCookie = created[0].usedCookie;
    const payRes = await fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: winnerCookie },
      body: JSON.stringify({
        holdId: winnerHold.id,
        idempotencyKey: 'winner-pay-1',
        paymentMethod: 'card',
      }),
    });
    assert.equal(payRes.status, 201);

    const ticketsRes = await fetch(`${baseUrl}/api/my-tickets`, {
      headers: { Cookie: winnerCookie },
    });
    const tickets = await ticketsRes.json();
    assert.equal(tickets.bookings.length, 1);
    assert.deepEqual(tickets.bookings[0].seatIds, ['VIP-A1']);

    // 6. Multi-concert isolation: VIP-A1 in neon-pulse-goa is still AVAILABLE
    const goaState = await (await fetch(`${baseUrl}/api/state?concertId=neon-pulse-goa`)).json();
    assert.equal(goaState.seats.find((s) => s.id === 'VIP-A1').status, 'AVAILABLE');

    // 7. Support message persisted to database
    const supRes = await fetch(`${baseUrl}/api/support`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Samarth Patel',
        email: 'samarth.tester@gmail.com',
        topic: 'Account & Login',
        message: 'Testing database support ticket storage.',
      }),
    });
    assert.equal(supRes.status, 201);
    const supCount = db.prepare('SELECT COUNT(*) AS cnt FROM support_messages').get().cnt;
    assert.equal(supCount, 1);

    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.invariants.ok, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
