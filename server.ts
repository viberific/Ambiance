/**
 * Optional static server for the built app (`npm run serve`).
 *
 * BUILD-03: this used to be the `dev` script and ran Vite in middleware mode,
 * which meant `npm run dev` booted an Express server just to proxy to Vite. It
 * also called dotenv.config() solely to read a GEMINI_API_KEY that nothing used.
 * `npm run dev` is now plain `vite`, and this file does one job: serve `dist`.
 *
 * L69: `serve` is the production script, so express and tsx are runtime
 * dependencies (package.json), PORT is validated instead of crashing on a typo,
 * a missing asset is a 404 instead of index.html with a 200 (which made a stale
 * cached bundle fail as "Unexpected token '<'" rather than as a missing file),
 * and every response carries basic security headers.
 */

import path from 'path';
import { fileURLToPath } from 'url';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Reads PORT strictly: a whole number from 1 to 65535, or the default. */
function readPort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim();
  const port = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`PORT must be a whole number from 1 to 65535, but it is "${raw}".`);
    process.exit(1);
  }
  return port;
}

const PORT = readPort(process.env.PORT, 3000);
const distPath = path.join(__dirname, 'dist');
const indexHtml = path.join(distPath, 'index.html');

/*
 * The CSP matches what the built app actually does:
 * - scripts and styles come from the bundle; index.html has one inline <style>
 *   (paints black before the bundle parses) and motion animates through inline
 *   style attributes, so styles need 'unsafe-inline'. Scripts do not.
 * - artwork comes from https image hosts, bundled SVGs are data: addresses and
 *   local albums are blob: addresses.
 * - the app talks to https APIs (weather, geocoding, GitHub releases) and, when
 *   run in a browser rather than the APK, to the sensor over plain http on the
 *   LAN, hence connect-src allows http: too.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https: http:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const app = express();
app.disable('x-powered-by');

app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
  next();
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// Any other /api address is a mistake, not a page.
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'Not found' });
});

app.use(
  express.static(distPath, {
    // index.html is served by the fallback below with no-store, never here.
    index: false,
    // Hashed asset filenames can be cached hard; index.html must not be.
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-store');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  }),
);

/*
 * SPA fallback, for page routes only. A request for a file (anything with an
 * extension, such as /assets/index-old.js after a redeploy) that static did not
 * find is a 404. Returning index.html for it would hand the browser HTML where
 * it expected JavaScript or CSS.
 */
app.get('*', (req: Request, res: Response) => {
  if (path.extname(req.path) !== '') {
    res.status(404).type('text/plain').send('Not found');
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(indexHtml, (err) => {
    if (err && !res.headersSent) {
      res
        .status(503)
        .type('text/plain')
        .send('The app has not been built yet. Run `npm run build` first.');
    }
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Ambient Canvas served from ${distPath} on http://localhost:${PORT}`);
});
