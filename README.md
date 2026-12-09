# StageLock — Full-Stack Concert Seat Booking Platform

- **GitHub Repository:** https://github.com/Samarth310/Tech-Ahir-
- **Localhost Server:** http://localhost:3000 (after running `npm start`)

## About StageLock

**StageLock** is a full-stack concert box-office web application built to handle high-demand ticket drops without race conditions, double-bookings, or failed-hold overcharges.

- **What It Solves:** When thousands of fans click the best seats at the exact same moment, StageLock enforces atomic seat locks, automatic hold timers that release unpaid seats back on sale, and idempotent payment verification so nobody pays for a seat they don't receive.
- **Full-Stack Features:** Gmail (`@gmail.com`) registration & login with salted `scrypt` password hashing, 4 multi-city concert tours, interactive tiered seat maps, real-time SSE updates across tabs, **My Tickets** e-ticket history, **About Us**, **Support**, and a built-in **50-Buyer Concurrency Race Lab**.
- **Tech Stack:** Node.js (`>= 20`), MongoDB Atlas (`mongodb` driver) with local SQLite (`node:sqlite`) fallback, Server-Sent Events (SSE), vanilla HTML/CSS/JS light-theme frontend, and automated `node:test` concurrency suite.



---

## Design Note: Scaling to 50,000 Seats & 500,000 Users in 10 Minutes

1. **Edge Virtual Waiting Room & Admission Control:** Absorb the initial 500,000-user arrival spike at the CDN/edge using cryptographic queue tokens and a token-bucket admission rate (e.g., admitting 5,000–10,000 active buyers per minute) so downstream booking services see smooth, predictable throughput instead of a thundering herd.
2. **Sharded Redis + Lua Atomic Seat Holds with Native TTL:** Partition the 50,000 seats by venue section across Redis Cluster shards and execute multi-seat holds inside single-threaded Lua scripts (`check all AVAILABLE -> set HELD + PEXPIRE`). Holds are strictly all-or-nothing and self-expire automatically without relying solely on background sweepers.
3. **Read/Write Separation with Delta Fanout:** Serve the 50,000-seat availability map from edge/read-replica caches and push compact seat-status deltas (`seatId -> HELD | AVAILABLE | SOLD`) over WebSockets or SSE fanout gateways, keeping heavy read traffic completely off the transactional lock store.
4. **Authoritative Relational Ledger (`UNIQUE` Seat Constraint):** Persist confirmed sales in PostgreSQL inside a serializable/row-locked transaction with a `UNIQUE (show_id, seat_id)` constraint on sold tickets and an ownership guard (`status = 'HELD' AND hold_id = $1 AND expires_at > NOW()`), making double-selling structurally impossible.
5. **Idempotent Payment Processing & Automatic Compensation:** Require a client-generated `idempotency_key` for every payment request so retries never double-charge; validate hold ownership before capture, and if an async payment gateway webhook succeeds milliseconds *after* hold expiration and seat re-acquisition, automatically trigger an idempotent refund/void so nobody ever pays for a seat they did not get.
6. **Hot-Seat Isolation, Rate Limiting & Audit Trail:** Apply per-user/IP rate limits and max-seats-per-hold caps, isolate hot tiers (front-row VIP) from general admission shards, and stream immutable state transitions (`HOLD_CREATED`, `HOLD_EXPIRED`, `PAYMENT_SUCCEEDED`) to an audit log for instant reconciliation.

---

## Application Pages & Features

- **Concerts (`#/concerts`):** Browse 4 distinct concerts across Mumbai, Bengaluru, Goa, and New Delhi with search, city filter, pricing range, and live free-seat counts.
- **Live Seat Map (`#/book/:concertId`):** Interactive tiered venue seat map, `15s` / `45s` / `120s` hold timers, idempotent checkout, decline retry, 50-Buyer Concurrency Race Lab, and live SSE Audit Ledger.
- **My Tickets (`#/tickets`):** Displays the signed-in Gmail user's active holds and confirmed e-tickets from the database.
- **About Us (`#/about`):** Architecture guarantees and live database connection status.
- **Support & FAQ (`#/support`):** FAQs and a live support ticket form saved into the `support_messages` database table.
- **Sign In / Create Gmail Account (`#/login`):** Validates `@gmail.com` addresses, hashes passwords with per-user random salt using `crypto.scryptSync`, and stores accounts & sessions in SQLite (`users`, `sessions`).

---

## Connecting MongoDB Atlas or Local SQLite

- **MongoDB Atlas (Primary when `DATABASE_URL` is set):** Implemented in [src/mongo-store.js](src/mongo-store.js) using atomic `findOneAndUpdate` single-seat CAS + locked multi-seat updates across `users`, `sessions`, `concerts`, `seats`, `holds`, `bookings`, `idempotency_keys`, `audit_log`, and `support_messages`.
- **SQLite Fallback (When `DATABASE_URL` is unset):** Uses Node's built-in ACID SQLite database at `./data/stagelock.db`.

To run with MongoDB Atlas locally:
1. Copy `.env.example` to `.env` (keep `.env` private; it is gitignored):
   ```bash
   cp .env.example .env
   ```
2. Set `DATABASE_URL=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/stagelock?retryWrites=true&w=majority` inside `.env`.

---

## Running Locally

**Requirements:** Node.js `>= 20.0.0`

```bash
# 1. Install dependencies (mongodb driver)
npm install

# 2. Start the full-stack server
npm start
# Open http://localhost:3000

# 3. Run automated auth, DB, and concurrency tests
npm test
```

---

## API Reference

| Method & Path | Purpose |
| :--- | :--- |
| `GET /api/health` | Database status + `verifyInvariants()` check |
| `POST /api/auth/register` | Register a `@gmail.com` account + salted `scrypt` password |
| `POST /api/auth/login` | Sign in with Gmail & password (sets `HttpOnly` session cookie) |
| `POST /api/auth/logout` | End active session |
| `GET /api/auth/me` | Get currently signed-in user & DB status |
| `GET /api/concerts` | List all concerts with live seat availability counts |
| `GET /api/state?concertId=...` | Full concert snapshot (`seats`, `counts`, `activeHolds`, `auditLog`) |
| `GET /api/events?concertId=...` | SSE live updates stream for a concert |
| `POST /api/holds` | Atomically hold 1–8 seats (requires Gmail login) |
| `DELETE /api/holds/:holdId` | Release active hold (requires owner login) |
| `POST /api/payments` | Idempotent checkout (`410` on expired hold, `$0` charged) |
| `GET /api/my-tickets` | List signed-in user's bookings & active holds |
| `POST /api/race` | Run 50-buyer concurrency race test on a seat |
| `POST /api/support` | Save support inquiry to `support_messages` table |
| `POST /api/reset` | Reset a concert's demo seats |
