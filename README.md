# StageLock — Full-Stack Concert Seat Booking Platform

A full-stack, light-theme concert ticket booking web application featuring **Gmail (`@gmail.com`) + password authentication** persisted in **SQLite**, **multi-concert browsing & seat maps**, **My Tickets**, **About Us**, **Support**, **all-or-nothing atomic seat holds**, **automatic TTL expiration**, **idempotent payments**, and **real-time Server-Sent Events (SSE)**.

- **GitHub Repository:** https://github.com/Samarth310/Tech-Ahir-
- **Live Demo (GitHub Pages):** https://samarth310.github.io/Tech-Ahir-/

> **Live Demo vs Local Full-Stack Mode:** GitHub Pages serves static assets only, so opening the live demo URL automatically runs the in-browser demo adapter (`public/engine-browser.js` + `localStorage`). Running `npm start` locally runs the full Node.js + SQLite backend (`data/stagelock.db`) with `scrypt` password hashing, HTTP-only session cookies, and multi-tab SSE sync.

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

## Connecting Your Own External Database Later

By default, the server uses Node's built-in ACID **SQLite** database stored at `./data/stagelock.db`.
To configure your own external database URL later:

1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
2. Add your database connection URI (`DATABASE_URL=...`) in `.env` and wire the external driver in [src/db.js](src/db.js).

---

## Running Locally

**Requirements:** Node.js `>= 20.0.0` (built-in `node:sqlite`, zero external `npm` dependencies).

```bash
# 1. Start the full-stack server
npm start
# Open http://localhost:3000

# 2. Run automated auth, DB, and concurrency tests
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
