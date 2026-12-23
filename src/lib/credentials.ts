/**
 * @file Where the sensor's admin password is kept. No React.
 */
import { getSecret, hasSecretStore, putSecret } from './native';
import { load, save } from './storage';
import type { SensorCredentials } from './types';

const KEY = 'sensorCredentials';

function parse(raw: unknown): SensorCredentials | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  return typeof value.user === 'string' && typeof value.password === 'string'
    ? { user: value.user, password: value.password }
    : null;
}

/**
 * L14: the password used to be kept as plain text in localStorage. On the TV
 * it now lives in the Keystore-encrypted store (SecretStore.java), and a copy
 * left in localStorage by an older version is moved there and deleted. A
 * browser preview, which has no secure store, still uses localStorage.
 */
export function loadCredentials(): SensorCredentials | null {
  const legacy = parse(load<unknown>(KEY, null));
  if (!hasSecretStore()) return legacy;

  if (legacy) {
    if (putSecret(KEY, JSON.stringify(legacy))) save(KEY, null);
    return legacy;
  }
  try {
    const stored = getSecret(KEY);
    return stored ? parse(JSON.parse(stored)) : null;
  } catch {
    return null;
  }
}

export function saveCredentials(credentials: SensorCredentials | null): void {
  if (hasSecretStore()) {
    const stored = putSecret(KEY, credentials ? JSON.stringify(credentials) : '');
    // Never leave a plain copy behind; fall back only if encryption failed.
    save(KEY, stored ? null : credentials);
    return;
  }
  save(KEY, credentials);
}
