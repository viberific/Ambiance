import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  SENSOR_NAME_MAX,
  SENSOR_NAME_SUFFIX,
  displayName,
  isLegacyNameFirmware,
  normaliseSensorName,
  sanitiseSensorName,
  sensorNameLength,
  stripSensorNameSuffix,
} from '../src/lib/sensor-utils';

/**
 * M18 / L24: the app predicts the name the sensor will store, so these rules
 * must match buildBroadcastName() in firmware/ambient_sensor.ino exactly.
 */

// Vitest runs from the repository root (jsdom gives import.meta.url an http: scheme).
const firmware = readFileSync(resolve(process.cwd(), 'firmware/ambient_sensor.ino'), 'utf8');

describe('name rules stay in lockstep with the firmware', () => {
  it('uses the same limit and suffix', () => {
    expect(firmware).toMatch(new RegExp(`SENSOR_NAME_MAX = ${SENSOR_NAME_MAX};`));
    expect(firmware).toContain(`SENSOR_NAME_SUFFIX = "${SENSOR_NAME_SUFFIX}";`);
  });

  it('treats the same characters as whitespace', () => {
    // Every code point the firmware's isNameWhitespace() lists must collapse here too.
    for (const cp of [
      0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f,
      0x205f, 0x3000, 0xfeff,
    ]) {
      expect(sanitiseSensorName(`a${String.fromCodePoint(cp)}b`)).toBe('a b');
    }
    // ...and nothing else, such as a zero-width space.
    expect(sanitiseSensorName('a\u200bb')).toBe('a\u200bb');
  });
});

describe('non-ASCII names', () => {
  it('keeps accented and non-Latin letters', () => {
    expect(normaliseSensorName('Café Ñandú')).toBe(`Café Ñandú${SENSOR_NAME_SUFFIX}`);
    expect(normaliseSensorName('Спальня')).toBe(`Спальня${SENSOR_NAME_SUFFIX}`);
  });

  it('counts the limit in characters, not UTF-16 units or bytes', () => {
    expect(sanitiseSensorName('é'.repeat(30))).toBe('é'.repeat(24));
    // Each emoji is two UTF-16 units and four UTF-8 bytes, but one character.
    const emoji = sanitiseSensorName('😀'.repeat(30));
    expect(sensorNameLength(emoji)).toBe(24);
    expect(emoji).toBe('😀'.repeat(24));
  });

  it('never cuts inside a character', () => {
    const name = sanitiseSensorName(`${'a'.repeat(23)}😀😀`);
    expect(name).toBe(`${'a'.repeat(23)}😀`);
    const loneSurrogate = Array.from(name).some(
      (ch) => ch.length === 1 && /[\ud800-\udfff]/.test(ch),
    );
    expect(loneSurrogate).toBe(false);
  });

  it('turns a lone surrogate into U+FFFD, as the firmware JSON reader does', () => {
    expect(sanitiseSensorName('\ud800Den')).toBe('\ufffdDen');
    expect(sanitiseSensorName('Den\udc00')).toBe('Den\ufffd');
  });

  it('counts characters with sensorNameLength', () => {
    expect(sensorNameLength('😀é')).toBe(2);
    expect(sensorNameLength('')).toBe(0);
  });
});

describe('control characters and whitespace', () => {
  it('removes control characters', () => {
    expect(sanitiseSensorName('Den\u0000\u0007\u001f\u007f')).toBe('Den');
    expect(sanitiseSensorName('\u001c\u001dHall')).toBe('Hall');
  });

  it('turns tabs and line breaks into single spaces', () => {
    expect(sanitiseSensorName('Living\tRoom\n')).toBe('Living Room');
    expect(sanitiseSensorName('  Living \r\n  Room  ')).toBe('Living Room');
  });

  it('collapses Unicode spaces', () => {
    expect(sanitiseSensorName('A\u00a0\u3000B')).toBe('A B');
  });

  it('collapses the gap left by a removed quote', () => {
    expect(sanitiseSensorName('a " b')).toBe('a b');
    expect(normaliseSensorName('Den "A"\\B')).toBe(`Den AB${SENSOR_NAME_SUFFIX}`);
  });

  it('returns nothing usable for a name that is only spaces or controls', () => {
    expect(normaliseSensorName(' \t\u0000\u3000 ')).toBe('');
  });

  it('removes a space left at the end by the cut', () => {
    expect(sanitiseSensorName(`${'x'.repeat(23)} yz`)).toBe('x'.repeat(23));
  });
});

describe('the suffix and 24-character names (L24)', () => {
  const full = 'Guest Bedroom Annex - am';

  it('keeps a real 24-character name that happens to end like the suffix', () => {
    expect(sensorNameLength(full)).toBe(24);
    expect(normaliseSensorName(full)).toBe(full + SENSOR_NAME_SUFFIX);
    expect(displayName(full + SENSOR_NAME_SUFFIX)).toBe(full);
    expect(displayName(full + SENSOR_NAME_SUFFIX, '7.0.0')).toBe(full);
    expect(displayName(full + SENSOR_NAME_SUFFIX, 'phase6-hardened-v2')).toBe(full);
  });

  it('keeps an exactly 24-character name of any kind', () => {
    for (const name of ['Upstairs Master Bedroom2', 'Shed - a'.padEnd(24, 'z'), 'é'.repeat(24)]) {
      expect(sensorNameLength(name)).toBe(24);
      expect(displayName(normaliseSensorName(name))).toBe(name);
    }
  });

  it('strips the suffix however often it was added, and with extra spaces', () => {
    expect(normaliseSensorName(`Kitchen  ${SENSOR_NAME_SUFFIX}${SENSOR_NAME_SUFFIX}`)).toBe(
      `Kitchen${SENSOR_NAME_SUFFIX}`,
    );
  });

  it('only repairs FW-11 damage for names from firmware that caused it', () => {
    const damaged = 'Living Room - ambient tv - ambient tv sensor';
    expect(displayName(damaged, 'phase5-hardened-v1')).toBe('Living Room');
    expect(displayName(damaged, '7.0.0')).toBe('Living Room - ambient tv');
    expect(stripSensorNameSuffix(damaged, true)).toBe('Living Room');
    expect(stripSensorNameSuffix(damaged)).toBe('Living Room - ambient tv');
  });

  it('recognises legacy firmware versions', () => {
    expect(isLegacyNameFirmware('phase5-hardened-v1')).toBe(true);
    expect(isLegacyNameFirmware('phase1')).toBe(true);
    expect(isLegacyNameFirmware('phase6-hardened-v2')).toBe(false);
    expect(isLegacyNameFirmware('phase10-x')).toBe(false);
    expect(isLegacyNameFirmware('7.0.0')).toBe(false);
    expect(isLegacyNameFirmware('mock-7.0.0')).toBe(false);
    expect(isLegacyNameFirmware(undefined)).toBe(false);
  });
});

describe('formatting is stable', () => {
  const samples = [
    'Living Room',
    'Café Ñandú',
    '😀'.repeat(30),
    'a " b',
    '  x\t\ty  ',
    'Guest Bedroom Annex - am',
    `Kitchen${SENSOR_NAME_SUFFIX}`,
    '\ud800x',
    'é'.repeat(24),
  ];

  it('gives the same result when a formatted name is formatted again', () => {
    for (const sample of samples) {
      const once = normaliseSensorName(sample);
      expect(normaliseSensorName(once)).toBe(once);
    }
  });

  it('round-trips the bare name through displayName', () => {
    for (const sample of samples) {
      const once = normaliseSensorName(sample);
      expect(normaliseSensorName(displayName(once))).toBe(once);
    }
  });
});
