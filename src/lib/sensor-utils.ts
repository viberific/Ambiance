/**
 * @file Pure sensor helpers (names, addresses, validation). No I/O. Mirrors firmware rules.
 */
/**
 * Pure sensor helpers: naming, addressing, payload validation.
 *
 * Deliberately free of any I/O import. sensor.ts pulls in CapacitorHttp, which
 * cannot load outside a native runtime, so keeping these functions here is what
 * makes them unit-testable — and it keeps the address/name rules, which must
 * stay in lockstep with the firmware, in one small auditable file.
 */

import type { SensorInfo, SensorStatus, Telemetry } from './types';

export const SENSOR_NAME_SUFFIX = ' - ambient tv sensor';
/**
 * Must match SENSOR_NAME_MAX in firmware/ambient_sensor.ino. Counted in Unicode
 * code points on both sides (see sanitiseSensorName()).
 */
export const SENSOR_NAME_MAX = 24;
export const SETUP_PORTAL_SSID = 'Ambient Setup';
export const DEFAULT_ADMIN_USER = 'admin';
export const MIN_ADMIN_PASSWORD_LENGTH = 10;

/**
 * Candidate hostnames for a sensor, most-likely-first.
 *
 * The mDNS name is tried before the cached IP because DHCP leases move and the
 * `.local` name does not.
 */
export function sensorTargets(sensor: Pick<SensorInfo, 'ip' | 'hostname'>): string[] {
  const targets: string[] = [];
  const push = (value: string | undefined) => {
    if (value && !targets.includes(value)) targets.push(value);
  };

  if (sensor.hostname) {
    const bare = sensor.hostname.replace(/\.local$/, '');
    push(`${bare}.local`);
    push(bare);
  }
  push(sensor.ip);
  return targets;
}

/** The /24 prefix of a dotted-quad, or null if it is not one. */
export function subnetOf(ip: string): string | null {
  if (!isIpv4(ip)) return null;
  return ip.split('.').slice(0, 3).join('.');
}

/**
 * L23: a part with a leading zero ("192.168.01.5") was accepted. Browsers read
 * such a part as octal and Java as decimal, so the app and the native HTTP
 * layer could disagree about which device that even is. Leading zeros are now
 * refused.
 */
export function isIpv4(value: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return false;
  return match.slice(1).every((octet) => {
    if (octet.length > 1 && octet.startsWith('0')) return false;
    const n = Number(octet);
    return n >= 0 && n <= 255;
  });
}

/**
 * WEB-01: JSON lives at /api/status. The old client polled `/`, which the
 * firmware 302-redirects to the HTML admin page at /ui.
 */
export function statusUrl(target: string, tvId?: string): string {
  // Firmware 7 answers `pairedToThisTv` only when told which TV is asking;
  // it no longer publishes the paired TV's id to everyone (L62).
  const query = tvId ? `?tvId=${encodeURIComponent(tvId)}` : '';
  return `http://${target}/api/status${query}`;
}

/**
 * Name rules. These must match the firmware (buildBroadcastName() and
 * sanitiseBareName() in firmware/ambient_sensor.ino) exactly, so the UI predicts
 * the name the sensor will actually store:
 *
 *  1. Lone UTF-16 surrogates become U+FFFD (the firmware's JSON reader does the
 *     same for an unpaired \uD800-style escape).
 *  2. `"` and `\` are removed (older firmware wrote names into JSON unescaped,
 *     FW-06, and a sensor that has not been reflashed still does).
 *  3. Control characters U+0000-U+001F and U+007F are removed, except the
 *     whitespace ones (tab, line feed, vertical tab, form feed, carriage
 *     return), which count as spaces.
 *  4. Runs of whitespace (exactly JavaScript's `\s` set, listed in
 *     NAME_WHITESPACE) become one space; leading and trailing space is removed.
 *  5. The broadcast suffix is removed from the end, as often as it appears.
 *  6. The name is cut to SENSOR_NAME_MAX Unicode code points (never inside a
 *     character), and a trailing space left by the cut is removed.
 *
 * M18: the app used to count UTF-16 units and the firmware bytes, so a name
 * with accents or emoji was cut differently on each side and flickered after
 * a rename.
 */
const NAME_WHITESPACE_RUN =
  /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g;

function isDroppedNameCodePoint(cp: number): boolean {
  if (cp === 0x22 || cp === 0x5c) return true; // " and \
  if (cp === 0x7f) return true;
  return cp < 0x20 && !(cp >= 0x09 && cp <= 0x0d);
}

/** Number of Unicode code points: the unit SENSOR_NAME_MAX is counted in. */
export function sensorNameLength(name: string): number {
  return Array.from(name).length;
}

/** UTF-8 length in bytes. Only used to recognise names damaged by old firmware, which cut by bytes. */
function utf8Length(value: string): number {
  let bytes = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x80) bytes += 1;
    else if (cp < 0x800) bytes += 2;
    else if (cp < 0x10000) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/**
 * True for firmware that re-formatted its stored name on every boot (before
 * phase6) and so may report a name damaged by FW-11. Later firmware repairs the
 * stored name once and never produces the damage, so its names are left alone.
 */
export function isLegacyNameFirmware(firmwareVersion: string | undefined): boolean {
  return typeof firmwareVersion === 'string' && /^phase[0-5](?!\d)/i.test(firmwareVersion.trim());
}

/**
 * Removes the broadcast suffix (repeatedly) from a stored sensor name.
 *
 * FW-11: firmware before phase6 re-formatted its stored name on every boot,
 * cutting it to 24 *bytes* including the old suffix and appending a new one,
 * so "Living Room" came back from a power cut as "Living Room - ambient tv -
 * ambient tv sensor". With `repairLegacyDamage` that signature (exactly 24
 * bytes ending in a cut-off start of the suffix) is cut back off.
 *
 * L24: the repair used to run on every name, so a real 24-character name that
 * happened to end in " - a" or " - am" lost its ending. A name from current
 * firmware can never carry the damage, so the repair is now only applied to
 * names from firmware that produced it (see isLegacyNameFirmware()).
 *
 * Mirrors stripBroadcastSuffix() in firmware/ambient_sensor.ino.
 */
export function stripSensorNameSuffix(name: string, repairLegacyDamage = false): string {
  let base = name;
  while (base.endsWith(SENSOR_NAME_SUFFIX)) base = base.slice(0, -SENSOR_NAME_SUFFIX.length);

  if (repairLegacyDamage && utf8Length(base) === SENSOR_NAME_MAX) {
    for (let cut = SENSOR_NAME_SUFFIX.length - 1; cut >= 3; cut--) {
      if (base.endsWith(SENSOR_NAME_SUFFIX.slice(0, cut))) {
        base = base.slice(0, -cut);
        break;
      }
    }
  }
  return base;
}

/**
 * The bare room name for display and for the rename field. Pass the sensor's
 * firmware version so names damaged by pre-phase6 firmware are repaired and
 * nothing else is touched.
 */
export function displayName(name: string, firmwareVersion?: string): string {
  return stripSensorNameSuffix(name, isLegacyNameFirmware(firmwareVersion)).trim();
}

/**
 * The bare room name exactly as the firmware will store it (without the
 * suffix), or '' if nothing usable is left. Steps 1-6 above.
 */
export function sanitiseSensorName(raw: string): string {
  let kept = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0xd800 && cp <= 0xdfff) {
      kept += '\ufffd';
      continue;
    }
    if (isDroppedNameCodePoint(cp)) continue;
    kept += ch;
  }

  let bare = kept.replace(NAME_WHITESPACE_RUN, ' ').trim();
  bare = stripSensorNameSuffix(bare);

  const codePoints = Array.from(bare);
  if (codePoints.length > SENSOR_NAME_MAX) {
    bare = codePoints.slice(0, SENSOR_NAME_MAX).join('');
  }
  return bare.replace(/ $/, '');
}

/**
 * Mirrors buildBroadcastName() in the firmware so the UI predicts exactly what
 * the device will store, rather than showing a name the sensor then changes.
 * Returns '' when nothing usable is left (the firmware would fall back to
 * "New Sensor").
 */
export function normaliseSensorName(raw: string): string {
  const bare = sanitiseSensorName(raw);
  return bare ? bare + SENSOR_NAME_SUFFIX : '';
}

export function isSensorStatus(value: unknown): value is SensorStatus {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    v.id.length > 0 &&
    typeof v.lux === 'number' &&
    typeof v.temp === 'number' &&
    typeof v.motion === 'boolean'
  );
}

export function telemetryFrom(status: SensorStatus): Telemetry {
  return {
    // The TCS34725 can emit nonsense while it settles after power-on.
    lux: Number.isFinite(status.lux) ? Math.max(0, status.lux) : 0,
    temp: Number.isFinite(status.temp) ? Math.max(0, status.temp) : 0,
    motion: status.motion === true,
    // M28: firmware 7 says when its colour sensor is missing; 0 lux then means
    // "no reading", not a pitch-dark room. Older firmware never says.
    lightKnown: status.sensorOk !== false,
  };
}

/** True when two readings would look identical on screen (E5). */
export function sameTelemetry(a: Telemetry, b: Telemetry): boolean {
  return (
    a.lux === b.lux &&
    a.temp === b.temp &&
    a.motion === b.motion &&
    (a.lightKnown !== false) === (b.lightKnown !== false)
  );
}

/**
 * Stand-in for "paired to some other TV" when firmware 7 only says
 * `paired: true, pairedToThisTv: false` and no longer names the other TV.
 */
export const PAIRED_ELSEWHERE = 'another-tv';

/**
 * WEB-46: a sensor added by typing something that is neither a dotted-quad nor
 * its own mDNS name (a router-assigned name, or `localhost:8080` for the mock)
 * was saved with no address at all. The very next poll could only try
 * `<hostname>.local`, so the sensor paired and then immediately went "lost".
 * Whatever address actually answered is kept as the fallback.
 */
function addressFrom(status: SensorStatus, target: string): string {
  if (isIpv4(target)) return target;
  const own = (status.hostname || '').replace(/\.local$/, '');
  if (own && (target === own || target === `${own}.local`)) return '';
  return target;
}

/**
 * `tvId` is this TV's own id. Firmware 7 reports whether the sensor is paired
 * to *this* TV rather than naming the TV it is paired to; older firmware still
 * names it. `pairedTvId` is always present as a key, undefined when unpaired,
 * so merging a fresh reading clears a pairing that has ended (M15).
 */
export function sensorFromStatus(status: SensorStatus, target: string, tvId = ''): SensorInfo {
  let pairedTvId: string | undefined;
  if (typeof status.pairedToThisTv === 'boolean') {
    pairedTvId =
      status.pairedToThisTv && tvId ? tvId : status.paired ? PAIRED_ELSEWHERE : undefined;
  } else {
    pairedTvId = status.pairedTvId || undefined;
  }
  return {
    id: status.id,
    name: status.name || 'Unknown Sensor',
    ip: addressFrom(status, target),
    hostname: status.hostname || undefined,
    pairedTvId,
    firmwareVersion: status.firmwareVersion,
    passwordNeedsChange: status.passwordNeedsChange === true,
  };
}
