const crypto = require('node:crypto');
const { BookingError } = require('./booking-engine');

const GMAIL_REGEX = /^[a-z0-9._%+-]+@gmail\.com$/i;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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

class AuthService {
  constructor(db, options = {}) {
    this.db = db;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
  }

  _normalizeGmail(email) {
    const clean = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!GMAIL_REGEX.test(clean)) {
      throw new BookingError(
        400,
        'INVALID_GMAIL',
        'Please enter a valid @gmail.com email address.'
      );
    }
    return clean;
  }

  _createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    const createdAt = this.now();
    const expiresAt = createdAt + SESSION_TTL_MS;
    this.db
      .prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(token, userId, createdAt, expiresAt);
    return { token, expiresAt };
  }

  register({ name, email, password }) {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanName.length < 2) {
      throw new BookingError(400, 'INVALID_NAME', 'Full name must be at least 2 characters.');
    }
    const cleanEmail = this._normalizeGmail(email);
    if (typeof password !== 'string' || password.length < 6) {
      throw new BookingError(
        400,
        'WEAK_PASSWORD',
        'Password must be at least 6 characters.'
      );
    }

    const existing = this.db
      .prepare('SELECT id FROM users WHERE email = ?')
      .get(cleanEmail);
    if (existing) {
      throw new BookingError(
        409,
        'EMAIL_EXISTS',
        'An account with this Gmail address already exists. Please sign in.'
      );
    }

    const userId = `usr_${crypto.randomUUID().slice(0, 12)}`;
    const createdAt = this.now();
    const passwordHash = hashPassword(password);

    this.db
      .prepare(
        'INSERT INTO users (id, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(userId, cleanName, cleanEmail, passwordHash, createdAt);

    const session = this._createSession(userId);
    return {
      user: { id: userId, name: cleanName, email: cleanEmail, createdAt },
      session,
    };
  }

  login({ email, password }) {
    const cleanEmail = this._normalizeGmail(email);
    if (typeof password !== 'string' || password.length === 0) {
      throw new BookingError(400, 'MISSING_PASSWORD', 'Password is required.');
    }

    const row = this.db
      .prepare('SELECT id, name, email, password_hash, created_at FROM users WHERE email = ?')
      .get(cleanEmail);

    if (!row || !verifyPassword(password, row.password_hash)) {
      throw new BookingError(
        401,
        'INVALID_CREDENTIALS',
        'Invalid Gmail address or password.'
      );
    }

    const session = this._createSession(row.id);
    return {
      user: {
        id: row.id,
        name: row.name,
        email: row.email,
        createdAt: row.created_at,
      },
      session,
    };
  }

  getUserByToken(token) {
    if (!token || typeof token !== 'string') return null;
    const now = this.now();
    const row = this.db
      .prepare(
        `SELECT u.id, u.name, u.email, u.created_at, s.expires_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token = ?`
      )
      .get(token);

    if (!row) return null;
    if (row.expires_at <= now) {
      this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
      return null;
    }

    return {
      id: row.id,
      name: row.name,
      email: row.email,
      createdAt: row.created_at,
    };
  }

  logout(token) {
    if (!token) return;
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  }
}

module.exports = { AuthService, SESSION_TTL_MS };
