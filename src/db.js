const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_CONCERTS = [
  {
    id: 'aether-echo-mumbai',
    title: 'Aether Echo — World Tour Finale',
    artist: 'Aether Echo',
    genre: 'Synth Pop & Live Visuals',
    city: 'Mumbai',
    venue: 'Midnight Arena, Mumbai',
    dateLabel: 'Sat, Dec 19 · 8:00 PM IST',
    description: '360-degree immersive stage finale featuring laser choreography, live brass, and full-arena surround audio.',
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

function loadDotEnv(rootDir) {
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const val = trimmed.slice(eqIndex + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

function createDatabase(options = {}) {
  const rootDir = options.rootDir || path.join(__dirname, '..');
  loadDotEnv(rootDir);

  const dbPath =
    options.dbPath ||
    process.env.SQLITE_PATH ||
    path.join(rootDir, 'data', 'stagelock.db');

  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS concerts (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      genre TEXT NOT NULL,
      city TEXT NOT NULL,
      venue TEXT NOT NULL,
      date_label TEXT NOT NULL,
      description TEXT NOT NULL,
      accent TEXT NOT NULL,
      tiers_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS seats (
      concert_id TEXT NOT NULL REFERENCES concerts(id) ON DELETE CASCADE,
      seat_id TEXT NOT NULL,
      tier TEXT NOT NULL,
      tier_label TEXT NOT NULL,
      row_label TEXT NOT NULL,
      seat_number INTEGER NOT NULL,
      price INTEGER NOT NULL,
      status TEXT NOT NULL,
      hold_id TEXT,
      held_by TEXT,
      held_by_user_id TEXT,
      hold_expires_at INTEGER,
      booking_id TEXT,
      sold_to TEXT,
      sold_to_user_id TEXT,
      sold_at INTEGER,
      PRIMARY KEY (concert_id, seat_id)
    );

    CREATE TABLE IF NOT EXISTS holds (
      id TEXT PRIMARY KEY,
      concert_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_label TEXT NOT NULL,
      seat_ids_json TEXT NOT NULL,
      total_amount INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      ttl_ms INTEGER NOT NULL,
      booking_id TEXT,
      paid_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      concert_id TEXT NOT NULL,
      hold_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_label TEXT NOT NULL,
      seat_ids_json TEXT NOT NULL,
      total_amount INTEGER NOT NULL,
      payment_method TEXT NOT NULL,
      paid_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      concert_id TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      type TEXT NOT NULL,
      summary TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS support_messages (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      topic TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_seats_concert_status ON seats(concert_id, status);
    CREATE INDEX IF NOT EXISTS idx_holds_concert_status ON holds(concert_id, status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings(user_id, paid_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_concert_ts ON audit_log(concert_id, timestamp DESC);
  `);

  seedConcertsIfMissing(db);

  function getDatabaseStatus() {
    return {
      driver: 'sqlite',
      storagePath: dbPath === ':memory:' ? ':memory:' : path.relative(rootDir, dbPath),
      externalUrlConfigured: Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim()),
    };
  }

  return { db, getDatabaseStatus, DEFAULT_CONCERTS };
}

function seedConcertsIfMissing(db) {
  const insertConcert = db.prepare(`
    INSERT OR IGNORE INTO concerts (
      id, title, artist, genre, city, venue, date_label, description, accent, tiers_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const countSeatsForConcert = db.prepare(
    'SELECT COUNT(*) AS cnt FROM seats WHERE concert_id = ?'
  );

  const insertSeat = db.prepare(`
    INSERT INTO seats (
      concert_id, seat_id, tier, tier_label, row_label, seat_number, price, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'AVAILABLE')
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const concert of DEFAULT_CONCERTS) {
      insertConcert.run(
        concert.id,
        concert.title,
        concert.artist,
        concert.genre,
        concert.city,
        concert.venue,
        concert.dateLabel,
        concert.description,
        concert.accent,
        JSON.stringify(concert.tiers)
      );

      const { cnt } = countSeatsForConcert.get(concert.id);
      if (cnt === 0) {
        for (const tier of concert.tiers) {
          for (const row of tier.rows) {
            for (let num = 1; num <= tier.seatsPerRow; num += 1) {
              const seatId = `${tier.id}-${row}${num}`;
              insertSeat.run(
                concert.id,
                seatId,
                tier.id,
                tier.label,
                row,
                num,
                tier.price
              );
            }
          }
        }
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = {
  createDatabase,
  DEFAULT_CONCERTS,
  loadDotEnv,
};
