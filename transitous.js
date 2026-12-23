// Client for the Transitous API (https://transitous.org/api/), with caching and a request cap
// because it is run by volunteers.
import { dedupeTrains, distance, nextDate, sameNumber, sameTrain, startOfDay } from './trains.js';

const BASE = 'https://api.transitous.org/api';
const RAIL = 'HIGHSPEED_RAIL,LONG_DISTANCE,NIGHT_RAIL,REGIONAL_FAST_RAIL,REGIONAL_RAIL';
const SECOND = 1000;
const HOUR = 3600 * SECOND;
const SAME_STATION = 1000; // metres
const GENERIC_NAME = /^(hauptbahnhof|hbf|bahnhof|bf)\b/i;

export class UpstreamError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function createTransitous({ fetch = globalThis.fetch, contact = '', maxPerMinute = 120, now = Date.now } = {}) {
  const userAgent = `track-me/0.1${contact ? ` (+${contact})` : ''}`;
  const cache = new Map();
  let recent = [];

  /** Connecting sometimes stalls at random, so give up early once and then try again patiently. */
  async function get(path, params, retry = true) {
    recent = recent.filter((t) => t > now() - 60 * SECOND);
    if (recent.length >= maxPerMinute) throw new UpstreamError('Too many requests right now', 429);
    recent.push(now());
    let res;
    try {
      res = await fetch(`${BASE}${path}?${new URLSearchParams(params)}`, {
        headers: { 'User-Agent': userAgent },
        signal: AbortSignal.timeout((retry ? 6 : 20) * SECOND),
      });
    } catch (error) {
      if (retry) return get(path, params, false);
      throw new UpstreamError(`No response for ${path}: ${error.cause?.code ?? error.name}`, 0);
    }
    if (!res.ok) throw new UpstreamError(`Status ${res.status} for ${path}`, res.status);
    return res.json();
  }

  /** Shares one request between simultaneous callers and keeps the result for `ttl`. */
  function cached(key, ttl, load) {
    const hit = cache.get(key);
    if (hit && hit.expires > now()) return hit.value;
    const value = load();
    cache.delete(key);
    cache.set(key, { value, expires: now() + ttl });
    value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key); });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return value;
  }

  function stations(text) {
    return cached(`geo|${text.toLowerCase()}`, 24 * HOUR, async () => {
      const found = await get('/v1/geocode', { text, type: 'STOP', mode: RAIL });
      const seen = [];
      for (const s of found) {
        if (seen.some((o) => o.name === s.name && distance(o, s) < 2000)) continue;
        const area = s.areas?.find((a) => a.default)?.name ?? '';
        seen.push({ id: s.id, name: s.name, area, country: s.country ?? '', lat: s.lat, lon: s.lon, tz: s.tz ?? 'Europe/Berlin' });
      }
      return seen.slice(0, 7);
    });
  }

  /** Feeds sometimes call a stop just "Hauptbahnhof"; put the town in front. */
  async function fullName(name, place) {
    if (!GENERIC_NAME.test(name)) return name;
    const at = `${place.lat.toFixed(3)},${place.lon.toFixed(3)}`;
    try {
      const town = await cached(`town|${at}`, 24 * HOUR, async () => {
        const found = await get('/v1/reverse-geocode', { place: at, type: 'STOP' });
        return found[0]?.areas?.find((a) => a.default)?.name ?? '';
      });
      return town ? `${town} ${name}` : name;
    } catch {
      return name;
    }
  }

  function toTrain(s) {
    return {
      tripId: s.tripId,
      name: s.displayName || s.routeShortName || s.tripShortName || 'Train',
      number: s.tripShortName ?? '',
      headsign: s.headsign || s.tripTo?.name || '',
      // Position of the last stop, if that is what the headsign names.
      end: s.tripTo && (!s.headsign || s.headsign === s.tripTo.name) ? { lat: s.tripTo.lat, lon: s.tripTo.lon } : null,
      scheduled: s.place.scheduledDeparture,
      departure: s.place.departure,
      live: Boolean(s.realTime),
      cancelled: Boolean(s.cancelled || s.tripCancelled),
      track: s.place.track ?? '',
      tz: s.place.tz ?? 'Europe/Berlin',
      lat: s.place.lat,
      lon: s.place.lon,
      startsHere: Boolean(s.tripFrom) && distance(s.tripFrom, s.place) < SAME_STATION,
    };
  }

  async function departuresIn(where, start, seconds) {
    const { stopTimes } = await get('/v6/stoptimes', {
      ...where, mode: RAIL, time: new Date(start).toISOString(), n: 1, window: seconds,
      withAlerts: false, realtimeMode: 'REALTIME_ANNOTATION_ONLY',
    });
    return stopTimes.filter((s) => s.place.scheduledDeparture).map(toTrain);
  }

  /** All trains leaving a station on a local calendar day. */
  function departures(stopId, date, tz) {
    return cached(`day|${stopId}|${date}`, 5 * 60 * SECOND, async () => {
      const start = startOfDay(date, tz).getTime();
      const end = startOfDay(nextDate(date), tz).getTime();
      const quarter = Math.ceil((end - start) / 4);
      const parts = await Promise.all([0, 1, 2, 3].map((i) =>
        departuresIn({ stopId }, start + i * quarter, quarter / SECOND)));
      return dedupeTrains(parts.flat().filter((t) => {
        const at = Date.parse(t.scheduled);
        return at >= start && at < end;
      }));
    });
  }

  async function withFullHeadsigns(trains) {
    return Promise.all(trains.map(async (t) => (
      { ...t, headsign: t.end ? await fullName(t.headsign, t.end) : t.headsign })));
  }

  /** One trip as the data source has it, which may end at a border. */
  function part(tripId) {
    return cached(`trip|${tripId}`, 45 * SECOND, async () => {
      const { legs } = await get('/v6/trip', { tripId, detailedLegs: false });
      const leg = legs[0];
      const stops = await Promise.all([leg.from, ...(leg.intermediateStops ?? []), leg.to].map(async (s) => ({
        name: await fullName(s.name, s),
        lat: s.lat,
        lon: s.lon,
        tz: s.tz ?? 'Europe/Berlin',
        scheduledArrival: s.scheduledArrival,
        arrival: s.arrival,
        arrivalIsLive: Boolean(leg.realTime && s.arrivalTimestampReason) && s.arrivalTimestampReason !== 'NO_RT_DATA',
        scheduledDeparture: s.scheduledDeparture,
        departure: s.departure,
        track: s.track ?? '',
        scheduledTrack: s.scheduledTrack ?? '',
        cancelled: Boolean(s.cancelled || leg.cancelled),
      })));
      return {
        tripId,
        name: leg.displayName || leg.routeShortName || leg.tripShortName || 'Train',
        number: leg.tripShortName ?? '',
        operator: leg.agencyName ?? '',
        cancelled: Boolean(leg.cancelled),
        endsAtHeadsign: !leg.headsign || leg.headsign === leg.to.name,
        fetchedAt: new Date(now()).toISOString(),
        stops,
      };
    });
  }

  /** The trip that carries on where this one ends under the same train number, if any. */
  function continuation(trip) {
    return cached(`next|${trip.tripId}`, HOUR, async () => {
      const end = trip.stops.at(-1);
      const near = await departuresIn(
        { center: `${end.lat},${end.lon}`, radius: 300 }, Date.parse(end.scheduledArrival), 45 * 60);
      const matches = near.filter((t) => t.startsHere && t.tripId !== trip.tripId && sameNumber(t, trip));
      return (matches.find((t) => t.live) ?? matches[0])?.tripId ?? null;
    });
  }

  /** A whole journey. Cross-border trains come in several parts, which are joined here. */
  async function trip(tripId) {
    let last = await part(tripId);
    const whole = { ...last, stops: [...last.stops] };
    for (let i = 0; i < 3 && !last.endsAtHeadsign; i++) {
      const nextId = await continuation(last);
      if (!nextId) break;
      last = await part(nextId);
      const border = whole.stops.pop();
      const { scheduledDeparture, departure } = last.stops[0];
      whole.stops.push({ ...border, scheduledDeparture, departure }, ...last.stops.slice(1));
      if (last.fetchedAt < whole.fetchedAt) whole.fetchedAt = last.fetchedAt;
    }
    return whole;
  }

  /** Finds a shared train again after its trip id changed in a timetable update. */
  function findAgain({ train, number, from }) {
    const key = `again|${train}|${number}|${from.scheduled}|${from.lat},${from.lon}`;
    return cached(key, 10 * 60 * SECOND, async () => {
      const near = await departuresIn(
        { center: `${from.lat},${from.lon}`, radius: 300 }, Date.parse(from.scheduled) - 60 * SECOND, 180);
      const matches = near.filter((t) =>
        Date.parse(t.scheduled) === Date.parse(from.scheduled) && sameTrain(t, { name: train, number }));
      return (matches.find((t) => t.live) ?? matches[0])?.tripId ?? null;
    });
  }

  return { stations, departures, withFullHeadsigns, trip, findAgain };
}
