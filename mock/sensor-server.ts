/**
 * Mock ambient sensor.
 *
 * Reproduces the HTTP contract of firmware/ambient_sensor.ino, including the
 * failure modes that were previously invisible to the app: 401 when no
 * credentials are sent, 428 while the factory password is still set, 409 when
 * the sensor is already paired to another TV, 429 for a minute after five
 * wrong passwords from the same address, 415 for a write that is not
 * `Content-Type: application/json`, and 413 for a body over 512 bytes.
 *
 * Without this, those paths could only be exercised by physically reflashing
 * an ESP32, which is why they went unnoticed for so long.
 *
 *   npm run mock:sensor
 *   npm run mock:sensor -- --port 8080 --secured --paired
 *   npm run mock:sensor -- --no-colour-sensor     # /api/status reports sensorOk: false
 */

import express from 'express';
import type { Request, Response } from 'express';

import { normaliseSensorName } from '../src/lib/sensor-utils';

interface MockState {
  id: string;
  name: string;
  hostname: string;
  pairedTvId: string;
  adminPassword: string;
  passwordNeedsChange: boolean;
  lux: number;
  temp: number;
  motion: boolean;
}

const args = process.argv.slice(2);

/** L70: `--port` with no value, or a value that is not a port, used to start on NaN. */
function readPort(): number {
  const index = args.indexOf('--port');
  if (index < 0) return 8080;
  const raw = args[index + 1];
  const port = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(
      `--port needs a number from 1 to 65535${raw === undefined ? '' : `, not "${raw}"`}.`,
    );
    process.exit(1);
  }
  return port;
}

const PORT = readPort();
const START_SECURED = args.includes('--secured');
const START_PAIRED = args.includes('--paired');
/** M28: the firmware reports a missing colour sensor instead of a dark room. */
const COLOUR_SENSOR_PRESENT = !args.includes('--no-colour-sensor');

const DEFAULT_PASSWORD = 'changeme';
const MIN_PASSWORD_BYTES = 10;
const MAX_PASSWORD_BYTES = 128;
const MAX_JSON_BODY = 512;
const SETUP_PORTAL_SSID = 'Ambient Setup';
const SETUP_PORTAL_KEY = 'mock7setupkey';
const NEW_SENSOR_NAME = 'New Sensor - ambient tv sensor';

const state: MockState = {
  id: 'AA:BB:CC:DD:EE:FF',
  name: 'Living Room - ambient tv sensor',
  hostname: 'ambient-aabbccddeeff',
  pairedTvId: START_PAIRED ? 'some-other-tv-id' : '',
  adminPassword: START_SECURED ? 'correcthorsebattery' : DEFAULT_PASSWORD,
  passwordNeedsChange: !START_SECURED,
  lux: 15,
  temp: 2800,
  motion: true,
};

/**
 * Slow drift so the smoothing and bucketing logic has something to chew on.
 * L70: like the firmware, colour temperature is 0 ("no reading") below 1 lux.
 */
let lastKelvin = state.temp;
setInterval(() => {
  const drift = (Math.random() - 0.5) * 6;
  state.lux = Math.max(0, Math.round((state.lux + drift) * 10) / 10);
  lastKelvin = Math.min(9000, Math.max(1800, Math.round(lastKelvin + (Math.random() - 0.5) * 120)));
  state.temp = state.lux < 1 ? 0 : lastKelvin;
  if (Math.random() < 0.1) state.motion = !state.motion;
}, 1000);

const app = express();

app.use((_req: Request, res: Response, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type,Authorization,X-Firmware-Version,X-Firmware-SHA256',
  );
  next();
});

app.options('*', (_req: Request, res: Response) => res.status(204).end());

function isSafeIdentifier(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

/**
 * L62: no password is needed for this, so it never names the paired TV: only
 * whether the sensor is paired, and whether it is paired to the TV named by
 * `?tvId=`. M28: `sensorOk` is false while the colour sensor is missing, and
 * lux and temp are then 0 meaning "no reading". Like the firmware, lux is a
 * whole number.
 */
function statusPayload(requestedTvId: unknown) {
  const sensorOk = COLOUR_SENSOR_PRESENT;
  const pairedToThisTv =
    state.pairedTvId.length > 0 &&
    typeof requestedTvId === 'string' &&
    isSafeIdentifier(requestedTvId) &&
    requestedTvId === state.pairedTvId;
  return {
    id: state.id,
    name: state.name,
    lux: sensorOk ? Math.round(state.lux) : 0,
    temp: sensorOk ? state.temp : 0,
    motion: state.motion,
    sensorOk,
    hostname: state.hostname,
    paired: state.pairedTvId.length > 0,
    pairedToThisTv,
    firmwareVersion: 'mock-7.0.0',
    authRequired: true,
    adminUser: 'admin',
    adminUiPath: '/ui',
    setupPortalSsid: SETUP_PORTAL_SSID,
    passwordMinLength: MIN_PASSWORD_BYTES,
    passwordMaxLength: MAX_PASSWORD_BYTES,
    uptimeSeconds: Math.floor(process.uptime()),
    passwordNeedsChange: state.passwordNeedsChange,
  };
}

/** WEB-01: `/` redirects to the HTML admin page, exactly as the firmware does. */
app.get('/', (_req: Request, res: Response) => res.redirect(302, '/ui'));

app.get('/ui', (_req: Request, res: Response) =>
  res.type('html').send('<!doctype html><title>Mock Ambient Sensor</title><h1>Mock sensor</h1>'),
);

const sendStatus = (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store').json(statusPayload(req.query.tvId));
};
app.get('/api/status', sendStatus);
app.get('/api/root-status', sendStatus);

/**
 * FW-12 / L61: mirrors the firmware's lockout. Five wrong passwords from one
 * address lock that address out for a minute; other devices are unaffected.
 * Like the firmware, at most eight addresses are tracked, the one seen least
 * recently forgotten first, preferring one that is not locked out.
 */
const AUTH_LOCK_MS = 60_000;
const AUTH_CLIENT_SLOTS = 8;

interface AuthClient {
  failures: number;
  lockStartMs: number | null;
  lastSeenMs: number;
}
const authClients = new Map<string, AuthClient>();

function clientKey(req: Request): string {
  return req.socket.remoteAddress ?? 'unknown';
}

function findAuthClient(key: string, create: boolean): AuthClient | undefined {
  const now = Date.now();
  const existing = authClients.get(key);
  if (existing) {
    existing.lastSeenMs = now;
    return existing;
  }
  if (!create) return undefined;

  if (authClients.size >= AUTH_CLIENT_SLOTS) {
    const lockActive = (c: AuthClient) =>
      c.lockStartMs !== null && now - c.lockStartMs < AUTH_LOCK_MS;
    const byAge = [...authClients.entries()].sort((a, b) => a[1].lastSeenMs - b[1].lastSeenMs);
    const victim = byAge.find(([, c]) => !lockActive(c)) ?? byAge[0];
    if (victim) authClients.delete(victim[0]);
  }
  const created: AuthClient = { failures: 0, lockStartMs: null, lastSeenMs: now };
  authClients.set(key, created);
  return created;
}

/** WEB-02: mirrors the firmware's HTTP Basic requirement. */
function requireAuth(req: Request, res: Response): boolean {
  const key = clientKey(req);
  const known = findAuthClient(key, false);
  if (known && known.lockStartMs !== null) {
    if (Date.now() - known.lockStartMs < AUTH_LOCK_MS) {
      res.status(429).json({ ok: false, error: 'too many attempts, try again shortly' });
      return false;
    }
    known.lockStartMs = null;
    known.failures = 0;
  }

  // FW-16: a request with no password at all is not a wrong guess.
  const fail = (counts: boolean) => {
    if (counts) {
      const client = findAuthClient(key, true);
      if (client) {
        client.failures += 1;
        if (client.failures >= 5) {
          client.lockStartMs = Date.now();
          client.failures = 0;
        }
      }
    }
    res
      .status(401)
      .set('WWW-Authenticate', 'Basic realm="Ambient Sensor"')
      .json({ ok: false, error: 'authentication required' });
    return false;
  };

  const header = req.headers.authorization ?? '';
  if (!header) return fail(false);
  if (!header.startsWith('Basic ')) return fail(true);

  const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator <= 0) return fail(true);
  const user = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);

  if (user !== 'admin' || password !== state.adminPassword) return fail(true);

  if (known) known.failures = 0;
  return true;
}

/** WEB-03: mirrors the firmware's 428 gate on sensitive writes. */
function requireRotatedPassword(res: Response): boolean {
  if (!state.passwordNeedsChange) return true;
  res.status(428).json({ ok: false, error: 'change default admin password first' });
  return false;
}

/** M31: only `application/json` (parameters such as charset allowed) is accepted on a write. */
function isJsonRequest(req: Request): boolean {
  const type = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  return type === 'application/json';
}

/**
 * L63: keeps at most MAX_JSON_BODY bytes. Anything longer is read past and
 * reported as too large, as the firmware does, rather than kept.
 */
function readBody(req: Request): Promise<{ text: string; tooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? '0');
    let tooLarge = Number.isFinite(declared) && declared > MAX_JSON_BODY;
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_JSON_BODY) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), tooLarge }));
    req.on('error', reject);
  });
}

type JsonObject = Record<string, unknown>;

/**
 * The firmware's gate for every write, in its order: 415, then 401 / 429,
 * then 428 where the factory password must be gone, then 413, then 400 for a
 * body that is not a JSON object. Resolves to the parsed object (an empty body
 * is `{}`), or null once a refusal has been sent.
 */
async function beginJsonWrite(
  req: Request,
  res: Response,
  needsRotatedPassword: boolean,
): Promise<JsonObject | null> {
  if (!isJsonRequest(req)) {
    res.status(415).json({ ok: false, error: 'Content-Type must be application/json' });
    return null;
  }
  if (!requireAuth(req, res)) return null;
  if (needsRotatedPassword && !requireRotatedPassword(res)) return null;

  const { text, tooLarge } = await readBody(req);
  if (tooLarge) {
    res.status(413).json({ ok: false, error: 'request body too large' });
    return null;
  }
  if (text.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as JsonObject;
    }
  } catch {
    // falls through to the 400 below
  }
  res.status(400).json({ ok: false, error: 'invalid JSON body' });
  return null;
}

/** Wraps an async handler so a rejected promise becomes a 500 instead of an unhandled rejection. */
function route(handler: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response) => {
    handler(req, res).catch((error: unknown) => {
      console.error(error);
      if (!res.headersSent) res.status(500).json({ ok: false, error: 'mock failure' });
    });
  };
}

app.post(
  '/api/name',
  route(async (req, res) => {
    const body = await beginJsonWrite(req, res, false);
    if (!body) return;
    if (body.name !== undefined && typeof body.name !== 'string') {
      return res.status(400).json({ ok: false, error: 'invalid JSON body' });
    }
    const name = typeof body.name === 'string' ? body.name : '';
    if (!name) return res.status(400).json({ ok: false, error: 'missing name field' });
    // Stored exactly as the firmware's buildBroadcastName() would store it.
    state.name = normaliseSensorName(name) || NEW_SENSOR_NAME;
    return res.json({ ok: true, name: state.name });
  }),
);

app.post(
  '/api/pair',
  route(async (req, res) => {
    const body = await beginJsonWrite(req, res, true);
    if (!body) return;
    if (body.tvId !== undefined && typeof body.tvId !== 'string') {
      return res.status(400).json({ ok: false, error: 'invalid JSON body' });
    }
    const tvId = typeof body.tvId === 'string' ? body.tvId : '';
    if (!isSafeIdentifier(tvId)) {
      return res.status(400).json({ ok: false, error: 'missing or invalid tvId' });
    }
    if (state.pairedTvId && state.pairedTvId !== tvId) {
      return res.status(409).json({ ok: false, error: 'already paired' });
    }
    state.pairedTvId = tvId;
    return res.json({ ok: true, paired: true });
  }),
);

app.post(
  '/api/unpair',
  route(async (req, res) => {
    const body = await beginJsonWrite(req, res, true);
    if (!body) return;
    state.pairedTvId = '';
    return res.json({ ok: true, paired: false });
  }),
);

/** Arduino's String::trim(): ASCII whitespace only. */
function trimAscii(value: string): string {
  return value.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, '');
}

function hasControlCharacter(value: string): boolean {
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || cp === 0x7f) return true;
  }
  return false;
}

app.post(
  '/api/admin-password',
  route(async (req, res) => {
    const body = await beginJsonWrite(req, res, false);
    if (!body) return;
    if (body.password !== undefined && typeof body.password !== 'string') {
      return res.status(400).json({ ok: false, error: 'invalid JSON body' });
    }
    const password = trimAscii(typeof body.password === 'string' ? body.password : '');
    // The firmware counts bytes of UTF-8, not characters.
    const bytes = Buffer.byteLength(password, 'utf8');
    if (bytes < MIN_PASSWORD_BYTES) {
      return res.status(400).json({ ok: false, error: 'password too short' });
    }
    if (bytes > MAX_PASSWORD_BYTES) {
      return res.status(400).json({ ok: false, error: 'password too long' });
    }
    if (hasControlCharacter(password)) {
      return res.status(400).json({ ok: false, error: 'password contains control characters' });
    }
    if (password === DEFAULT_PASSWORD) {
      return res.status(400).json({ ok: false, error: 'choose a different password' });
    }
    state.adminPassword = password;
    state.passwordNeedsChange = false;
    return res.json({ ok: true });
  }),
);

app.post(
  '/api/factory-reset',
  route(async (req, res) => {
    const body = await beginJsonWrite(req, res, true);
    if (!body) return;
    state.pairedTvId = '';
    state.name = NEW_SENSOR_NAME;
    state.adminPassword = DEFAULT_PASSWORD;
    state.passwordNeedsChange = true;
    return res.json({ ok: true, reset: true, restarting: true });
  }),
);

/** M32: the setup network's Wi-Fi key, for a signed-in owner. */
app.get('/api/setup-network', (req: Request, res: Response) => {
  if (!requireAuth(req, res)) return;
  if (!requireRotatedPassword(res)) return;
  res
    .set('Cache-Control', 'no-store')
    .json({ ok: true, ssid: SETUP_PORTAL_SSID, password: SETUP_PORTAL_KEY });
});

app.use((_req: Request, res: Response) => {
  res.status(404).json({ ok: false, error: 'not found' });
});

app.listen(PORT, () => {
  console.log(`Mock ambient sensor listening on http://localhost:${PORT}`);
  console.log(`  status            GET  /api/status`);
  console.log(`  admin password    ${state.adminPassword}`);
  console.log(`  needs rotation    ${state.passwordNeedsChange}`);
  console.log(`  paired to         ${state.pairedTvId || '(nothing)'}`);
  console.log(`  colour sensor     ${COLOUR_SENSOR_PRESENT ? 'present' : 'missing'}`);
  console.log(`\nAdd it in the app with the manual IP field: localhost:${PORT}`);
});
