const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createDatabase, loadDotEnv } = require('./db');
const { AuthService, SESSION_TTL_MS } = require('./auth-service');
const { BookingEngine, BookingError, DEFAULT_CONCERT_ID } = require('./booking-engine');
const { MongoStore } = require('./mongo-store');

const SESSION_COOKIE = 'stagelock_sid';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function parseCookies(headerValue) {
  const cookies = {};
  if (!headerValue) return cookies;
  for (const part of headerValue.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    cookies[key] = val;
  }
  return cookies;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 64 * 1024) {
        reject(new BookingError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 64KB limit.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new BookingError(400, 'INVALID_JSON', 'Request body must be valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function makeSessionCookie(token, maxAgeSec) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}

function createAppServer(options = {}) {
  const rootDir = options.rootDir || path.join(__dirname, '..');
  const publicDir = options.publicDir || path.join(rootDir, 'public');
  loadDotEnv(rootDir);

  const sseClients = new Set();
  const broadcastChange = (event) => {
    const payload = `event: state\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      if (!client.res.writableEnded && client.concertId === event.concertId) {
        client.res.write(payload);
      }
    }
  };

  const mongoUri = options.mongoUri || (options.dbPath === ':memory:' ? '' : process.env.DATABASE_URL || '');
  const useMongo = /^mongodb(\+srv)?:\/\//i.test(mongoUri.trim());

  let db = null;
  let auth = null;
  let engine = null;
  let getDatabaseStatus = null;
  let readyPromise = Promise.resolve();

  if (useMongo) {
    const mongo = new MongoStore({
      uri: mongoUri,
      now: options.now,
      onChange: broadcastChange,
    });
    auth = mongo;
    engine = mongo;
    getDatabaseStatus = () => mongo.getDatabaseStatus();
    readyPromise = mongo.connect();
  } else {
    const sqlite = createDatabase({ dbPath: options.dbPath, rootDir });
    db = sqlite.db;
    getDatabaseStatus = sqlite.getDatabaseStatus;
    auth = new AuthService(db, { now: options.now });
    engine = new BookingEngine({
      db,
      getDatabaseStatus,
      now: options.now,
      onChange: broadcastChange,
    });
  }

  const sweepIntervalMs = options.sweepIntervalMs || (useMongo ? 1000 : 250);
  const sweepTimer = setInterval(() => {
    Promise.resolve(engine.sweepExpired()).catch(() => {});
  }, sweepIntervalMs);
  sweepTimer.unref();

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      if (!client.res.writableEnded) {
        client.res.write(': keepalive\n\n');
      }
    }
  }, 15_000);
  heartbeatTimer.unref();

  async function getSessionUser(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    if (!token) return { user: null, token: null };
    return { user: await auth.getUserByToken(token), token };
  }

  async function requireUser(req) {
    const { user } = await getSessionUser(req);
    if (!user) {
      throw new BookingError(
        401,
        'AUTH_REQUIRED',
        'Please sign in with your Gmail account and password to continue.'
      );
    }
    return user;
  }

  function serveStatic(reqPath, res) {
    const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
    const resolved = path.resolve(publicDir, `.${cleanPath}`);
    const rootResolved = path.resolve(publicDir);

    if (!resolved.startsWith(rootResolved)) {
      sendJson(res, 403, { error: 'FORBIDDEN', message: 'Access denied.' });
      return;
    }

    fs.readFile(resolved, (err, data) => {
      if (err) {
        if (err.code === 'ENOENT') {
          sendJson(res, 404, { error: 'NOT_FOUND', message: 'Resource not found.' });
        } else {
          sendJson(res, 500, { error: 'READ_ERROR', message: 'Failed to read static file.' });
        }
        return;
      }
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
      });
      res.end(data);
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      await readyPromise;

      if (req.method === 'GET' && pathname === '/api/health') {
        const invariants = await engine.verifyInvariants();
        sendJson(res, invariants.ok ? 200 : 500, {
          ok: invariants.ok,
          database: getDatabaseStatus(),
          invariants,
          serverTime: engine.now(),
          sseClients: sseClients.size,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/me') {
        const { user } = await getSessionUser(req);
        sendJson(res, 200, { user, database: getDatabaseStatus() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/register') {
        const body = await readJsonBody(req);
        const { user, session } = await auth.register({
          name: body.name,
          email: body.email,
          password: body.password,
        });
        sendJson(
          res,
          201,
          { user },
          { 'Set-Cookie': makeSessionCookie(session.token, Math.floor(SESSION_TTL_MS / 1000)) }
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const { user, session } = await auth.login({
          email: body.email,
          password: body.password,
        });
        sendJson(
          res,
          200,
          { user },
          { 'Set-Cookie': makeSessionCookie(session.token, Math.floor(SESSION_TTL_MS / 1000)) }
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        const { token } = await getSessionUser(req);
        await auth.logout(token);
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': makeSessionCookie('', 0) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/concerts') {
        sendJson(res, 200, {
          concerts: await engine.listConcerts(),
          serverTime: engine.now(),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        const concertId = url.searchParams.get('concertId') || DEFAULT_CONCERT_ID;
        sendJson(res, 200, await engine.getSnapshot(concertId));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        const concertId = url.searchParams.get('concertId') || DEFAULT_CONCERT_ID;
        const snapshot = await engine.getSnapshot(concertId);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const initial = {
          concertId,
          reason: 'connected',
          timestamp: engine.now(),
          snapshot,
        };
        res.write(`event: state\ndata: ${JSON.stringify(initial)}\n\n`);
        const client = { res, concertId };
        sseClients.add(client);
        req.on('close', () => {
          sseClients.delete(client);
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/holds') {
        const user = await requireUser(req);
        const body = await readJsonBody(req);
        const hold = await engine.createHold({
          concertId: body.concertId || DEFAULT_CONCERT_ID,
          seatIds: body.seatIds,
          userId: user.id,
          userLabel: `${user.name} (${user.email})`,
          ttlMs: body.ttlMs,
        });
        sendJson(res, 201, { hold, serverTime: engine.now() });
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/holds/')) {
        const user = await requireUser(req);
        const holdId = decodeURIComponent(pathname.slice('/api/holds/'.length));
        const hold = await engine.releaseHold({ holdId, userId: user.id });
        sendJson(res, 200, { hold, serverTime: engine.now() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/payments') {
        const user = await requireUser(req);
        const body = await readJsonBody(req);
        const receipt = await engine.payHold({
          holdId: body.holdId,
          userId: user.id,
          idempotencyKey: body.idempotencyKey,
          paymentMethod: body.paymentMethod,
          simulateOutcome: body.simulateOutcome,
        });
        sendJson(res, receipt.idempotentReplay ? 200 : 201, {
          receipt,
          serverTime: engine.now(),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/my-tickets') {
        const user = await requireUser(req);
        sendJson(res, 200, {
          ...(await engine.getUserTickets(user.id)),
          serverTime: engine.now(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/race') {
        await requireUser(req);
        const body = await readJsonBody(req);
        const concertId = body.concertId || DEFAULT_CONCERT_ID;
        const snapshot = await engine.getSnapshot(concertId);
        let targetSeatId = body.seatId;
        if (!targetSeatId || targetSeatId === 'AUTO') {
          const firstAvail = snapshot.seats.find((s) => s.status === 'AVAILABLE');
          if (!firstAvail) {
            throw new BookingError(409, 'NO_AVAILABLE_SEATS', 'No available seats left to race.');
          }
          targetSeatId = firstAvail.id;
        }

        const racers = Array.from({ length: 50 }, (_, idx) => {
          const num = String(idx + 1).padStart(2, '0');
          return Promise.resolve()
            .then(() =>
              engine.createHold({
                concertId,
                seatIds: [targetSeatId],
                userId: `sim_fan_${num}@gmail.com`,
                userLabel: `Fan-${num} (sim)`,
                ttlMs: body.ttlMs || 15_000,
                recordConflictAudit: false,
              })
            )
            .then(
              (hold) => ({ ok: true, racerName: `Fan-${num}`, hold }),
              (err) => ({ ok: false, racerName: `Fan-${num}`, error: err.message })
            );
        });

        const outcomes = await Promise.all(racers);
        const winners = outcomes.filter((o) => o.ok);
        const blocked = outcomes.filter((o) => !o.ok);
        const invariants = await engine.verifyInvariants(concertId);

        sendJson(res, 200, {
          concertId,
          targetSeatId,
          totalRequests: 50,
          winnerCount: winners.length,
          winnerLabel: winners[0] ? winners[0].racerName : null,
          blockedCount: blocked.length,
          doubleBookings: Math.max(0, winners.length - 1),
          invariants,
          snapshot: await engine.getSnapshot(concertId),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/reset') {
        await requireUser(req);
        const body = await readJsonBody(req);
        const concertId = body.concertId || DEFAULT_CONCERT_ID;
        const snapshot = await engine.resetArena(concertId);
        sendJson(res, 200, snapshot);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/support') {
        const { user } = await getSessionUser(req);
        const body = await readJsonBody(req);
        const saved = await engine.saveSupportMessage({
          userId: user ? user.id : null,
          name: body.name || (user ? user.name : ''),
          email: body.email || (user ? user.email : ''),
          topic: body.topic,
          message: body.message,
        });
        sendJson(res, 201, { ticket: saved });
        return;
      }

      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        serveStatic(pathname, res);
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: `Route ${req.method} ${pathname} not found.` });
    } catch (err) {
      if (err instanceof BookingError) {
        sendJson(res, err.status, {
          error: err.code,
          message: err.message,
          ...err.extra,
          serverTime: engine.now(),
        });
        return;
      }
      sendJson(res, 500, {
        error: 'INTERNAL_ERROR',
        message: err && err.message ? err.message : 'Unexpected server error.',
      });
    }
  });

  server.on('close', () => {
    clearInterval(sweepTimer);
    clearInterval(heartbeatTimer);
    for (const client of sseClients) {
      if (!client.res.writableEnded) {
        client.res.end();
      }
    }
    sseClients.clear();
    if (useMongo) {
      engine.close().catch(() => {});
    } else if (db) {
      db.close();
    }
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  });

  return { server, engine, auth, db, ready: readyPromise, getDatabaseStatus };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server, ready, getDatabaseStatus } = createAppServer();
  ready
    .then(() => {
      server.listen(port, () => {
        const dbInfo = getDatabaseStatus();
        console.log(
          `StageLock Concert Booking app listening at http://localhost:${port} (DB: ${dbInfo.driver} -> ${dbInfo.storagePath})`
        );
      });
    })
    .catch((err) => {
      console.error('Failed to connect database:', err);
      process.exit(1);
    });
}

module.exports = { createAppServer };
