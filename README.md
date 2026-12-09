# StageLock — Concert Seat Booking Service

A high-concurrency concert seat booking service built for correctness under contention: **all-or-nothing atomic seat holds**, **automatic TTL expiration**, **idempotent expiry-safe payments**, **real-time Server-Sent Events (SSE) synchronization**, and an interactive **50-Buyer Concurrency Race Lab**.

- **GitHub Repository:** https://github.com/Samarth310/Tech-Ahir-
- **Live Demo (GitHub Pages):** https://samarth310.github.io/Tech-Ahir-/

> **Note on Live Demo vs Local Server:** GitHub Pages hosts static assets only, so opening the live demo link automatically activates the in-browser atomic booking engine (`public/engine-browser.js`). Running `npm start` locally starts the full Node.js backend (`src/server.js`) with multi-client SSE sync and disk snapshot persistence.

---

## Design Note: Scaling to 50,000 Seats & 500,000 Users in 10 Minutes

1. **Edge Virtual Waiting Room & Admission Control:** Absorb the initial 500,000-user arrival spike at the CDN/edge using cryptographic queue tokens and a token-bucket admission rate (e.g., admitting 5,000–10,000 active buyers per minute) so downstream booking services see smooth, predictable throughput instead of a thundering herd.
2. **Sharded Redis + Lua Atomic Seat Holds with Native TTL:** Partition the 50,000 seats by venue section across Redis Cluster shards and execute multi-seat holds inside single-threaded Lua scripts (`check all AVAILABLE -> set HELD + PEXPIRE`). Holds are strictly all-or-nothing and self-expire automatically without relying solely on background sweepers.
3. **Read/Write Separation with Delta Fanout:** Serve the 50,000-seat availability map from edge/read-replica caches and push compact seat-status deltas (`seatId -> HELD | AVAILABLE | SOLD`) over WebSockets or SSE fanout gateways, keeping heavy read traffic completely off the transactional lock store.
4. **Authoritative Relational Ledger (`UNIQUE` Seat Constraint):** Persist confirmed sales in PostgreSQL inside a serializable/row-locked transaction with a `UNIQUE (show_id, seat_id)` constraint on sold tickets and an ownership guard (`status = 'HELD' AND hold_id = $1 AND expires_at > NOW()`), making double-selling structurally impossible.
5. **Idempotent Payment Processing & Automatic Compensation:** Require a client-generated `idempotency_key` for every payment request so retries never double-charge; validate hold ownership before capture, and if an async payment gateway webhook succeeds milliseconds *after* hold expiration and seat re-acquisition, automatically trigger an idempotent refund/void so nobody ever pays for a seat they did not get.
6. **Hot-Seat Isolation, Rate Limiting & Audit Trail:** Apply per-user/IP rate limits and max-seats-per-hold caps, isolate hot tiers (front-row VIP) from general admission shards, and stream immutable state transitions (`HOLD_CREATED`, `HOLD_EXPIRED`, `PAYMENT_SUCCEEDED`) to an audit log for instant reconciliation.

---

## Implemented Core Guarantees

| Invariant | How StageLock Enforces It |
| :--- | :--- |
| **At most one buyer per seat** | Synchronous atomic check-and-lock in [`BookingEngine.createHold`](src/booking-engine.js); multi-seat requests fail with `409 Conflict` without locking partial seats. |
| **Holds expire automatically** | Dual mechanism: lazy expiration (`sweepExpired()`) on every read/write plus a `250ms` active sweeper that returns expired seats to `AVAILABLE` and broadcasts updates via SSE. |
| **Nobody pays for a lost seat** | [`BookingEngine.payHold`](src/booking-engine.js) runs `sweepExpired()` first, checks hold ownership and `ACTIVE` state, and rejects expired holds with `410 Gone` (`charged: false`). |
| **No double charges on retry** | Every payment requires an `idempotencyKey`; duplicate submissions return the cached receipt (`idempotentReplay: true`) without charging again, and key reuse across different payloads returns `422`. |
| **Real-time multi-tab sync** | `GET /api/events` streams live `state` snapshots over Server-Sent Events to all connected browsers whenever holds are created, released, expired, or paid. |

---

## Project Structure

```text
├── src/
│   ├── booking-engine.js       # Atomic state machine, TTL expiry, idempotent payments, invariant verifier
│   └── server.js               # Zero-dependency Node.js HTTP + SSE server & static file host
├── public/
│   ├── index.html              # Interactive concert arena UI + Concurrency Race Lab
│   ├── styles.css              # Responsive dark-mode arena styling
│   ├── app.js                  # Live SSE client with automatic static-demo fallback
│   └── engine-browser.js       # In-browser atomic engine for GitHub Pages static demo
├── tests/
│   └── booking-engine.test.js  # Unit, expiry, idempotency, and 100-request concurrency tests
├── .github/workflows/
│   └── deploy-pages.yml        # Automated GitHub Pages deployment workflow
└── package.json
```

---

## Running Locally

**Requirements:** Node.js `>= 20.0.0` (zero external `npm` dependencies required).

```bash
# 1. Start the live booking server
npm start
# Open http://localhost:3000

# 2. Run automated unit & concurrency tests
npm test
```

### Features to Try in the UI
1. **Multi-Buyer Competition:** Switch between `Samarth`, `Alex`, `Priya`, and `Riya` (or open two browser tabs side by side) to watch live hold locks and countdown timers sync in real time.
2. **Automatic Hold Expiration:** Select `15s (Fast Expiry Demo)`, hold a seat, and let the timer hit `0.0s`—the seat automatically returns to `AVAILABLE`.
3. **50-Buyer Concurrency Race Lab:** Click **Launch 50-Buyer Race** to fire 50 simultaneous `POST /api/holds` requests against the same seat via `Promise.all` and verify `1 Winner (201)` / `49 Blocked (409)` / `0 Double-Books`.
4. **Idempotent Payment Safety:** Confirm a booking and click **Test Idempotent Double-Pay (Same Key)** to verify retries return the original receipt with `$0` extra charge, or click **Simulate Decline** to verify failed cards preserve your active hold until expiry.

---

## API Reference

| Method & Path | Purpose |
| :--- | :--- |
| `GET /api/health` | Server health + `verifyInvariants()` consistency check |
| `GET /api/state` | Full arena snapshot (`seats`, `counts`, `activeHolds`, `auditLog`, `metrics`) |
| `GET /api/events` | Server-Sent Events (`text/event-stream`) live state stream |
| `POST /api/holds` | Atomically hold 1–8 seats (`{ seatIds, userId, ttlMs }`) |
| `DELETE /api/holds/:holdId` | Release an active hold (`{ userId }`) |
| `POST /api/payments` | Idempotent checkout (`{ holdId, userId, idempotencyKey, paymentMethod, simulateOutcome }`) |
| `POST /api/reset` | Reset all 130 seats and metrics for fresh demos |
