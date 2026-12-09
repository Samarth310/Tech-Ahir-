const test = require('node:test');
const assert = require('node:assert/strict');
const { BookingEngine, BookingError } = require('../src/booking-engine');
const { createAppServer } = require('../src/server');

test('holds seats atomically and rejects partial multi-seat conflicts', () => {
  let clock = 1_000_000;
  const engine = new BookingEngine({ now: () => clock });

  const hold1 = engine.createHold({
    seatIds: ['VIP-A1', 'VIP-A2'],
    userId: 'Samarth',
    ttlMs: 30_000,
  });
  assert.equal(hold1.seatIds.length, 2);
  assert.equal(hold1.totalAmount, 500);

  // Alex tries to hold VIP-A2 and VIP-A3 together -> must fail completely without locking VIP-A3
  assert.throws(
    () =>
      engine.createHold({
        seatIds: ['VIP-A2', 'VIP-A3'],
        userId: 'Alex',
        ttlMs: 30_000,
      }),
    (err) => err instanceof BookingError && err.status === 409 && err.code === 'SEAT_CONFLICT'
  );

  const snap = engine.getSnapshot();
  const seatA3 = snap.seats.find((s) => s.id === 'VIP-A3');
  assert.equal(seatA3.status, 'AVAILABLE', 'VIP-A3 must remain available on atomic rollback');
  assert.equal(engine.verifyInvariants().ok, true);
});

test('hold expires automatically and returns seats back on sale', () => {
  let clock = 2_000_000;
  const engine = new BookingEngine({ now: () => clock });

  const hold = engine.createHold({
    seatIds: ['GOLD-C1'],
    userId: 'Priya',
    ttlMs: 15_000,
  });
  assert.equal(hold.expiresAt, 2_015_000);

  // Still held at 14.999s
  clock += 14_999;
  assert.equal(engine.getSnapshot().counts.held, 1);

  // Expires at exactly 15.000s
  clock += 1;
  const snap = engine.getSnapshot();
  assert.equal(snap.counts.held, 0);
  assert.equal(snap.counts.available, 130);

  // Another user can now acquire GOLD-C1
  const hold2 = engine.createHold({
    seatIds: ['GOLD-C1'],
    userId: 'Riya',
    ttlMs: 15_000,
  });
  assert.equal(hold2.userId, 'Riya');
  assert.equal(engine.verifyInvariants().ok, true);
});

test('payment after hold expiry is rejected with 410 and zero charge', () => {
  let clock = 3_000_000;
  const engine = new BookingEngine({ now: () => clock });

  const hold = engine.createHold({
    seatIds: ['VIP-A5'],
    userId: 'Samarth',
    ttlMs: 10_000,
  });

  // Advance past expiry
  clock += 10_500;

  assert.throws(
    () =>
      engine.payHold({
        holdId: hold.id,
        userId: 'Samarth',
        idempotencyKey: 'pay-expired-1',
      }),
    (err) =>
      err instanceof BookingError &&
      err.status === 410 &&
      err.code === 'HOLD_EXPIRED' &&
      err.extra.charged === false
  );

  const snap = engine.getSnapshot();
  assert.equal(snap.counts.sold, 0);
  assert.equal(snap.counts.revenue, 0);
  assert.equal(snap.seats.find((s) => s.id === 'VIP-A5').status, 'AVAILABLE');
  assert.equal(engine.verifyInvariants().ok, true);
});

test('idempotency key prevents double charging and detects mismatched payload reuse', () => {
  let clock = 4_000_000;
  const engine = new BookingEngine({ now: () => clock });

  const hold = engine.createHold({
    seatIds: ['SILVER-F1', 'SILVER-F2'],
    userId: 'Alex',
    ttlMs: 60_000,
  });

  const first = engine.payHold({
    holdId: hold.id,
    userId: 'Alex',
    idempotencyKey: 'idem-alex-1',
    paymentMethod: 'upi',
  });
  assert.equal(first.charged, true);
  assert.equal(first.idempotentReplay, false);
  assert.equal(first.totalAmount, 190);

  // Exact retry with same key returns same booking without charging again
  const retry = engine.payHold({
    holdId: hold.id,
    userId: 'Alex',
    idempotencyKey: 'idem-alex-1',
    paymentMethod: 'upi',
  });
  assert.equal(retry.bookingId, first.bookingId);
  assert.equal(retry.idempotentReplay, true);
  assert.equal(engine.getSnapshot().counts.revenue, 190);

  // Reusing same key for a different hold fails with 422
  const hold2 = engine.createHold({
    seatIds: ['SILVER-F3'],
    userId: 'Alex',
    ttlMs: 60_000,
  });
  assert.throws(
    () =>
      engine.payHold({
        holdId: hold2.id,
        userId: 'Alex',
        idempotencyKey: 'idem-alex-1',
        paymentMethod: 'upi',
      }),
    (err) => err instanceof BookingError && err.status === 422
  );
  assert.equal(engine.verifyInvariants().ok, true);
});

test('card decline keeps hold active so buyer can retry successfully', () => {
  let clock = 5_000_000;
  const engine = new BookingEngine({ now: () => clock });

  const hold = engine.createHold({
    seatIds: ['BRONZE-I1'],
    userId: 'Priya',
    ttlMs: 30_000,
  });

  assert.throws(
    () =>
      engine.payHold({
        holdId: hold.id,
        userId: 'Priya',
        idempotencyKey: 'idem-decline-1',
        simulateOutcome: 'declined',
      }),
    (err) => err instanceof BookingError && err.status === 402 && err.extra.charged === false
  );

  // Seat is still held by Priya and can be paid with a new key
  const receipt = engine.payHold({
    holdId: hold.id,
    userId: 'Priya',
    idempotencyKey: 'idem-retry-2',
    simulateOutcome: 'success',
  });
  assert.equal(receipt.charged, true);
  assert.equal(engine.getSnapshot().counts.sold, 1);
  assert.equal(engine.verifyInvariants().ok, true);
});

test('HTTP concurrency stress test: 100 simultaneous requests for one seat yield 1 winner and 0 double-bookings', async () => {
  const { server, engine } = createAppServer({
    snapshotPath: null,
    sweepIntervalMs: 50,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 100 concurrent buyers race for VIP-A1
    const requests = Array.from({ length: 100 }, (_, i) =>
      fetch(`${baseUrl}/api/holds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seatIds: ['VIP-A1'],
          userId: `Buyer-${i + 1}`,
          ttlMs: 15_000,
        }),
      }).then(async (res) => ({ status: res.status, body: await res.json() }))
    );

    const results = await Promise.all(requests);
    const created = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409);

    assert.equal(created.length, 1, 'Exactly one buyer must win the hold');
    assert.equal(conflicts.length, 99, 'All other 99 buyers must receive 409 Conflict');

    const winner = created[0].body.hold;

    // 25 concurrent payment calls with distinct keys on the winning hold -> only 1 succeeds
    const payAttempts = Array.from({ length: 25 }, (_, i) =>
      fetch(`${baseUrl}/api/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          holdId: winner.id,
          userId: winner.userId,
          idempotencyKey: `race-pay-${i}`,
          paymentMethod: 'card',
        }),
      }).then(async (res) => ({ status: res.status, body: await res.json() }))
    );

    const payResults = await Promise.all(payAttempts);
    const paid = payResults.filter((r) => r.status === 201);
    const alreadyPaid = payResults.filter((r) => r.status === 409);

    assert.equal(paid.length, 1, 'Seat can be sold only once');
    assert.equal(alreadyPaid.length, 24);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.invariants.ok, true);
    assert.equal(engine.getSnapshot().counts.sold, 1);

    // Hold + release + reset over HTTP
    const holdRes = await fetch(`${baseUrl}/api/holds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seatIds: ['GOLD-C1'], userId: 'Samarth', ttlMs: 15_000 }),
    });
    assert.equal(holdRes.status, 201);
    const { hold: tempHold } = await holdRes.json();

    const releaseRes = await fetch(`${baseUrl}/api/holds/${encodeURIComponent(tempHold.id)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'Samarth' }),
    });
    assert.equal(releaseRes.status, 200);

    const resetRes = await fetch(`${baseUrl}/api/reset`, { method: 'POST' });
    assert.equal(resetRes.status, 200);
    const resetSnap = await resetRes.json();
    assert.equal(resetSnap.counts.available, 130);
    assert.equal(resetSnap.counts.sold, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
