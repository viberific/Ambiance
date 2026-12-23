/**
 * @file Weather fetch, WMO code -> icon mapping, unit formatting.
 */
/**
 * Weather via Open-Meteo, with reverse geocoding via BigDataCloud.
 */

import type { TemperatureUnit } from './types';

export type WeatherIconName =
  'clear' | 'partly-cloudy' | 'cloudy' | 'fog' | 'drizzle' | 'rain' | 'snow' | 'thunderstorm';

/**
 * WEB-10: the previous mapping was a chain of range checks that mis-sorted the
 * WMO code table:
 *
 *   if (code < 70 || (code >= 80 && code <= 82)) return rain;
 *   if (code < 80 || code >= 85)                 return snow;   // <-- bug
 *   return thunderstorm;
 *
 * Codes 95-99 are thunderstorms, but they satisfy `code >= 85`, so the snow
 * branch caught them first and the thunderstorm branch was unreachable for
 * every real code. Storms displayed a snow cloud. Code 3 (overcast) also fell
 * into the "partly cloudy" branch, and the fog range swallowed drizzle.
 *
 * Replaced with an explicit lookup over the actual WMO 4677 table.
 */
export function weatherIconFor(code: number): WeatherIconName {
  if (!Number.isFinite(code)) return 'cloudy';

  // 0 clear, 1 mainly clear, 2 partly cloudy, 3 overcast
  if (code === 0) return 'clear';
  if (code === 1 || code === 2) return 'partly-cloudy';
  if (code === 3) return 'cloudy';

  // 45, 48 fog
  if (code === 45 || code === 48) return 'fog';

  // 51-57 drizzle (incl. freezing drizzle)
  if (code >= 51 && code <= 57) return 'drizzle';

  // 61-67 rain, 80-82 rain showers
  if (code >= 61 && code <= 67) return 'rain';
  if (code >= 80 && code <= 82) return 'rain';

  // 71-77 snow, 85-86 snow showers
  if (code >= 71 && code <= 77) return 'snow';
  if (code === 85 || code === 86) return 'snow';

  // 95, 96, 99 thunderstorm
  if (code >= 95) return 'thunderstorm';

  return 'cloudy';
}

/** WEB-25: the display was hardcoded to Celsius with no way to change it. */
export function formatTemperature(celsius: number | null, unit: TemperatureUnit): string {
  if (celsius === null || !Number.isFinite(celsius)) return unit === 'f' ? '--°F' : '--°C';
  if (unit === 'f') return `${Math.round((celsius * 9) / 5 + 32)}°F`;
  return `${Math.round(celsius)}°C`;
}

/**
 * L19: the label used to be "Calgary, CA-AB" (the raw ISO region code) or,
 * when no region came back, just "Calgary" with the country lost. The region
 * is now its short form ("AB"), and the country is used when there is none.
 */
export function shortLocationName(
  city?: string,
  subdivision?: string,
  countryCode?: string,
): string {
  const primary = (city ?? '').trim();
  const region = (subdivision ?? '').trim().replace(/^[A-Z]{2}-/, '');
  const secondary = region || (countryCode ?? '').trim();
  const full = [primary, secondary].filter(Boolean).join(', ');
  if (!full) return 'Unknown Location';
  if (full.length <= 22) return full;
  return `${full.slice(0, 21).trimEnd()}…`;
}

export interface WeatherReading {
  temperatureC: number;
  code: number;
  location: string;
}

export interface Coordinates {
  latitude: number;
  longitude: number;
}

/** Why a location could not be found. */
export type LocationFailure = 'denied' | 'unavailable' | 'timeout' | 'unsupported';

export type PositionResult =
  { ok: true; coords: Coordinates } | { ok: false; reason: LocationFailure };

/**
 * Coordinates rounded to two decimal places, about a kilometre. PRIVACY.md
 * promises the weather services an approximate location (L60); the exact fix
 * used to be sent as-is.
 */
export function approximate(coords: Coordinates): Coordinates {
  const round = (value: number) => Math.round(value * 100) / 100;
  return { latitude: round(coords.latitude), longitude: round(coords.longitude) };
}

/**
 * M20: every failure used to be reported as "Location Access Denied". On a
 * TV the usual failures are a timeout or no location provider at all, and the
 * real reason is now kept.
 */
export function getPosition(timeoutMs = 8000, maximumAgeMs = 60 * 60_000): Promise<PositionResult> {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    return Promise.resolve({ ok: false, reason: 'unsupported' });
  }
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (position) =>
        resolve({
          ok: true,
          coords: approximate({
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
          }),
        }),
      (error) =>
        resolve({
          ok: false,
          reason: error.code === 1 ? 'denied' : error.code === 3 ? 'timeout' : 'unavailable',
        }),
      // E25: a TV does not move; an hour-old fix is as good as a new one.
      { enableHighAccuracy: false, timeout: timeoutMs, maximumAge: maximumAgeMs },
    );
  });
}

/**
 * M20: whether location is already granted, without asking. Null when the
 * WebView cannot say (then asking is the only way to find out).
 */
export async function locationPermissionState(): Promise<PermissionState | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) return null;
    const status = await navigator.permissions.query({ name: 'geolocation' });
    return status.state;
  } catch {
    return null;
  }
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Parses an Open-Meteo current_weather payload. Null when it is unusable. */
export function parseCurrentWeather(
  payload: unknown,
): { temperatureC: number; code: number } | null {
  if (!payload || typeof payload !== 'object') return null;
  const current = (payload as { current_weather?: unknown }).current_weather;
  if (!current || typeof current !== 'object') return null;
  const { temperature, weathercode } = current as Record<string, unknown>;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature)) return null;
  return {
    temperatureC: temperature,
    code: typeof weathercode === 'number' && Number.isFinite(weathercode) ? weathercode : 0,
  };
}

/** Parses a BigDataCloud reverse-geocode payload into a short place name. */
export function parseLocationName(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as Record<string, unknown>;
  const city = typeof data.city === 'string' && data.city ? data.city : undefined;
  const locality = typeof data.locality === 'string' && data.locality ? data.locality : undefined;
  const subdivision =
    typeof data.principalSubdivisionCode === 'string' && data.principalSubdivisionCode
      ? data.principalSubdivisionCode
      : typeof data.principalSubdivision === 'string' && data.principalSubdivision
        ? data.principalSubdivision
        : undefined;
  const country =
    typeof data.countryCode === 'string' && data.countryCode ? data.countryCode : undefined;

  if (!city && !locality) return null;
  return shortLocationName(city ?? locality, subdivision, country);
}

/**
 * WEB-11: the payload is validated; a malformed or rate-limited response
 * returns null instead of throwing.
 *
 * E25: the place name is looked up only when the location has changed
 * (`knownLocation` carries the last one), and when it is needed it is fetched
 * at the same time as the weather rather than after it.
 */
export async function fetchWeather(
  coords: Coordinates,
  knownLocation: string | null = null,
): Promise<WeatherReading | null> {
  const { latitude, longitude } = approximate(coords);
  const weatherUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${latitude}` +
    `&longitude=${longitude}&current_weather=true&temperature_unit=celsius`;
  const placeUrl =
    `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${latitude}` +
    `&longitude=${longitude}&localityLanguage=en`;

  const [weatherPayload, placePayload] = await Promise.all([
    fetchJson(weatherUrl, 8000),
    knownLocation === null ? fetchJson(placeUrl, 6000) : Promise.resolve(null),
  ]);

  const weather = parseCurrentWeather(weatherPayload);
  if (!weather) return null;

  return {
    ...weather,
    location: knownLocation ?? parseLocationName(placePayload) ?? 'Unknown Location',
  };
}
