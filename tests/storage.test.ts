import { beforeEach, describe, expect, it, vi } from 'vitest';

async function freshStorage() {
  vi.resetModules();
  return import('../src/lib/storage');
}

beforeEach(() => {
  window.localStorage.clear();
});

describe('storage', () => {
  it('round-trips values and reports whether a key exists', async () => {
    const storage = await freshStorage();
    expect(storage.has('tvId')).toBe(false);
    expect(storage.save('tvId', 'tv-1')).toBe(true);
    expect(storage.has('tvId')).toBe(true);
    expect(storage.load('tvId', '')).toBe('tv-1');
  });

  it('never lets legacy values overwrite current ones (L17)', async () => {
    window.localStorage.setItem('ambient.v3.tvId', JSON.stringify('current'));
    window.localStorage.setItem('ambient.v3.settings', JSON.stringify({ blackModeEnabled: true }));
    window.localStorage.setItem('ambient_tv_id_v1', 'legacy');
    window.localStorage.setItem('ambient_black_mode_v1', 'false');
    window.localStorage.setItem('ambient_oled_saver_minutes_v1', '15');
    const storage = await freshStorage();
    storage.migrateLegacyStorage();
    expect(storage.load('tvId', '')).toBe('current');
    expect(storage.load<Record<string, unknown>>('settings', {})).toEqual({
      blackModeEnabled: true,
      oledSaverMinutes: 15,
    });
    // Legacy keys are removed once their values are safe.
    expect(window.localStorage.getItem('ambient_tv_id_v1')).toBeNull();
    expect(window.localStorage.getItem('ambient_black_mode_v1')).toBeNull();
  });

  it('fills an empty key from legacy data', async () => {
    window.localStorage.setItem('ambient_tv_id_v1', 'legacy');
    const storage = await freshStorage();
    storage.migrateLegacyStorage();
    expect(storage.load('tvId', '')).toBe('legacy');
  });

  it('clears stored data but keeps what it is told to', async () => {
    const storage = await freshStorage();
    storage.save('tvId', 'tv-1');
    storage.save('settings', { a: 1 });
    storage.clearStoredData(['tvId']);
    expect(storage.load('tvId', '')).toBe('tv-1');
    expect(storage.has('settings')).toBe(false);
  });

  it('writes a debounced value once the wait is over', async () => {
    vi.useFakeTimers();
    const storage = await freshStorage();
    const write = storage.debouncedSave<number>('brightness', 1000);
    write(1);
    write(2);
    expect(storage.has('brightness')).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(storage.load('brightness', 0)).toBe(2);
    vi.useRealTimers();
  });
});
