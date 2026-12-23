/**
 * @file Owns weather state and refresh.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  fetchWeather,
  getPosition,
  locationPermissionState,
  type Coordinates,
  type LocationFailure,
} from '../lib/weather';

const REFRESH_MS = 15 * 60 * 1000;
/**
 * L1: a failed refresh keeps the last reading, but only while it is this
 * fresh. It used to be kept with no limit, so a TV that lost its internet
 * showed the same temperature as "now" for days.
 */
const MAX_READING_AGE_MS = 60 * 60 * 1000;
/** E25: the place name is looked up again only when the TV moves this far. */
const SAME_PLACE_DEGREES = 0.05;

export type WeatherStatus = 'disabled' | 'locating' | 'ready' | 'denied' | 'unavailable' | 'error';

/** What turning weather on found out about location access. */
export type LocationAccess = 'granted' | 'denied' | 'unavailable';

export interface UseWeatherResult {
  status: WeatherStatus;
  temperatureC: number | null;
  code: number;
  /** The place name, only once a reading has arrived. Never a status message (L8). */
  location: string;
  /** What the overlay shows: the place, or a status message. */
  label: string;
  refresh: () => void;
  requestPermission: () => Promise<LocationAccess>;
}

function labelFor(status: WeatherStatus, location: string): string {
  switch (status) {
    case 'disabled':
      return 'Weather Off';
    case 'locating':
      return 'Locating…';
    case 'denied':
      return 'Location Access Denied';
    case 'unavailable':
      return 'Location Unavailable';
    case 'error':
      return 'Weather Unavailable';
    default:
      return location;
  }
}

function statusForFailure(reason: LocationFailure): WeatherStatus {
  return reason === 'denied' ? 'denied' : 'unavailable';
}

export function useWeather(enabled: boolean): UseWeatherResult {
  const [status, setStatus] = useState<WeatherStatus>('disabled');
  const [temperatureC, setTemperatureC] = useState<number | null>(null);
  const [code, setCode] = useState(0);
  const [location, setLocation] = useState('');

  // Guards against a late response from a previous enable/disable cycle
  // overwriting current state.
  const generation = useRef(0);
  const lastReadingAt = useRef(0);
  const lastRunAt = useRef(0);
  /** E25: the last fix and the place name found for it. */
  const lastPlace = useRef<{ coords: Coordinates; name: string } | null>(null);
  /** E25: the fix taken while turning weather on, reused by the first refresh. */
  const primedCoords = useRef<Coordinates | null>(null);

  const run = useCallback(async () => {
    const id = ++generation.current;
    lastRunAt.current = Date.now();
    // Only the first lookup says "Locating…", so a refresh does not blink the
    // place name off the screen.
    setStatus((current) => (current === 'ready' ? current : 'locating'));

    let coords = primedCoords.current;
    primedCoords.current = null;
    if (!coords) {
      const position = await getPosition();
      if (id !== generation.current) return;
      if (!position.ok) {
        // M20: a timeout or a missing location provider is not a denial.
        setStatus(statusForFailure(position.reason));
        setTemperatureC(null);
        return;
      }
      coords = position.coords;
    }

    const known = lastPlace.current;
    const samePlace =
      known !== null &&
      Math.abs(known.coords.latitude - coords.latitude) < SAME_PLACE_DEGREES &&
      Math.abs(known.coords.longitude - coords.longitude) < SAME_PLACE_DEGREES;

    const reading = await fetchWeather(coords, samePlace ? known.name : null);
    if (id !== generation.current) return;

    if (!reading) {
      const tooOld = Date.now() - lastReadingAt.current > MAX_READING_AGE_MS;
      if (tooOld) setTemperatureC(null);
      setStatus((current) => (current === 'ready' && !tooOld ? current : 'error'));
      return;
    }

    if (reading.location !== 'Unknown Location') {
      lastPlace.current = { coords, name: reading.location };
    }
    lastReadingAt.current = Date.now();
    setTemperatureC(reading.temperatureC);
    setCode(reading.code);
    setLocation(reading.location);
    setStatus('ready');
  }, []);

  useEffect(() => {
    if (!enabled) {
      generation.current += 1;
      setStatus('disabled');
      setTemperatureC(null);
      setLocation('');
      return;
    }

    void run();
    /*
     * E9: nothing is fetched while another app is in front. Coming back
     * refreshes straight away if a refresh was missed.
     */
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void run();
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRunAt.current > REFRESH_MS) {
        void run();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, run]);

  /*
   * M20: turning weather on used to take a location fix just to ask for
   * permission, then a second one for the first reading, and called any
   * failure a denial. Permission already granted is now read without asking,
   * only a real denial stops weather from turning on, and the fix taken here
   * is reused by the first reading.
   */
  const requestPermission = useCallback(async (): Promise<LocationAccess> => {
    if ((await locationPermissionState()) === 'granted') return 'granted';
    const position = await getPosition();
    if (position.ok) {
      primedCoords.current = position.coords;
      return 'granted';
    }
    return position.reason === 'denied' ? 'denied' : 'unavailable';
  }, []);

  const refresh = useCallback(() => void run(), [run]);

  return {
    status,
    temperatureC,
    code,
    location: status === 'ready' ? location : '',
    label: labelFor(status, location),
    refresh,
    requestPermission,
  };
}
