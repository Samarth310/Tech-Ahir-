const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { BookingEngine, BookingError } = require('./booking-engine');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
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

function createAppServer(options = {}) {
  const publicDir = options.publicDir || path.join(__dirname, '..', 'public');
  const snapshotPath =
    options.snapshotPath !== undefined
      ? options.snapshotPath
      : path.join(__dirname, '..', 'data', 'arena-state.json');

  const sseClients = new Set();

  const engine = new BookingEngine({
    snapshotPath,
    now: options.now,
    onChange: (event) => {
      const payload = `event: state\ndata: ${JSON.stringify(event)}\n\n`;
      for (const client of sseClients) {
        if (!client.writableEnded) {
          client.write(payload);
        }
      }
    },
  });

  const sweepIntervalMs = options.sweepIntervalMs || 250;
  const sweepTimer = setInterval(() => {
    engine.sweepExpired();
  }, sweepIntervalMs);
  sweepTimer.unref();

  const heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      if (!client.writableEnded) {
        client.write(': keepalive\n\n');
      }
    }
  }, 15_000);
  heartbeatTimer.unref();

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
      if (req.method === 'GET' && pathname === '/api/health') {
        const invariants = engine.verifyInvariants();
        sendJson(res, invariants.ok ? 200 : 500, {
          ok: invariants.ok,
          invariants,
          serverTime: engine.now(),
          sseClients: sseClients.size,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, engine.getSnapshot());
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const initial = {
          reason: 'connected',
          timestamp: engine.now(),
          snapshot: engine.getSnapshot(),
        };
        res.write(`event: state\ndata: ${JSON.stringify(initial)}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/holds') {
        const body = await readJsonBody(req);
        const hold = engine.createHold({
          seatIds: body.seatIds,
          userId: body.userId,
          ttlMs: body.ttlMs,
        });
        sendJson(res, 201, { hold, serverTime: engine.now() });
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/holds/')) {
        const holdId = decodeURIComponent(pathname.slice('/api/holds/'.length));
        const body = await readJsonBody(req);
        const userId = url.searchParams.get('userId') || body.userId;
        const hold = engine.releaseHold({ holdId, userId });
        sendJson(res, 200, { hold, serverTime: engine.now() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/payments') {
        const body = await readJsonBody(req);
        const receipt = engine.payHold({
          holdId: body.holdId,
          userId: body.userId,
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

      if (req.method === 'POST' && pathname === '/api/reset') {
        const snapshot = engine.resetArena();
        sendJson(res, 200, snapshot);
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
      if (!client.writableEnded) {
        client.end();
      }
    }
    sseClients.clear();
  });

  return { server, engine };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { server } = createAppServer();
  server.listen(port, () => {
    console.log(`Concert Seat Booking server listening at http://localhost:${port}`);
  });
}

module.exports = { createAppServer };
