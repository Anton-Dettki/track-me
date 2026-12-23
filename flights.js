// Flights from AeroDataBox (https://aerodatabox.com). The free plan allows only about
// 200 lookups a month, so refreshes follow how much can change and how soon.
import { delayMinutes } from './trains.js';
import { createUsage } from './usage.js';

const HOST = 'aerodatabox.p.rapidapi.com';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const FLYING = ['Departed', 'EnRoute', 'Approaching'];

export class FlightError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

/** "lh 2034" -> "LH2034", or null if it cannot be a flight number. */
export function flightNumber(text) {
  const m = /^([A-Z][A-Z0-9]|\d[A-Z]|[A-Z]{3})0*([1-9]\d{0,3})([A-Z]?)$/.exec(
    String(text ?? '').toUpperCase().replace(/[\s-]/g, ''));
  return m ? m[1] + m[2] + m[3] : null;
}

// AeroDataBox writes times as "2026-12-24 09:05Z".
function toIso(time) {
  if (!time?.utc) return null;
  const text = time.utc.replace(' ', 'T');
  const ms = Date.parse(/Z|[+-]\d\d:\d\d$/.test(text) ? text : `${text}Z`);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function toMovement(m = {}) {
  const airport = m.airport ?? {};
  const code = airport.iata || airport.icao || '';
  // The full name, because the town alone can be an odd nickname ("Jo'anna" for Johannesburg).
  const town = airport.name || airport.municipalityName || 'Unknown airport';
  const scheduled = toIso(m.scheduledTime);
  const actual = toIso(m.revisedTime) ?? toIso(m.runwayTime);
  return {
    code: code || town,
    name: code ? `${town} (${code})` : town,
    tz: airport.timeZone || 'UTC',
    scheduled: scheduled ?? actual,
    actual,
    terminal: m.terminal ?? '',
    gate: m.gate ?? '',
    belt: m.baggageBelt ?? '',
  };
}

export function toFlight(raw) {
  return {
    name: raw.number,
    airline: raw.airline?.name ?? '',
    status: raw.status ?? 'Unknown',
    from: toMovement(raw.departure),
    to: toMovement(raw.arrival),
  };
}

/** Same shape as a train's journeyStatus, so one page can show both. */
export function flightStatus(flight, now) {
  const { from, to, status } = flight;
  const departure = from.actual ?? from.scheduled;
  const departureDelay = delayMinutes(from.actual, from.scheduled);
  const live = Boolean(to.actual);
  // Without live data from the destination, a late start is the best clue there is.
  const estimated = !live && departureDelay > 0;
  const arrival = to.actual
    ?? (estimated ? new Date(Date.parse(to.scheduled) + departureDelay * MINUTE).toISOString() : to.scheduled);

  const reason = { Canceled: 'flight', CanceledUncertain: 'uncertain', Diverted: 'diverted' }[status] ?? null;
  const landed = status === 'Arrived';
  const departed = landed || FLYING.includes(status);
  let state = 'enroute';
  if (reason) state = 'cancelled';
  else if (landed || now >= Date.parse(arrival)) state = 'arrived';
  else if (!departed && now < Date.parse(departure)) state = 'before';

  const stop = (m, expected) => ({ name: m.name, scheduled: m.scheduled, expected, track: '', cancelled: false, tz: m.tz });
  return {
    kind: 'flight',
    train: flight.name,
    operator: flight.airline,
    live,
    estimated,
    confirmed: landed,
    departed,
    state,
    reason,
    arrival,
    scheduledArrival: to.scheduled,
    delay: delayMinutes(arrival, to.scheduled),
    departureDelay,
    leavesFrom: { terminal: from.terminal, gate: from.gate },
    arrivesAt: { terminal: to.terminal, gate: to.gate, belt: to.belt },
    tz: to.tz,
    stops: [stop(from, departure), stop(to, arrival)],
  };
}

/** How long a result stays good enough. */
export function refreshAfter(flight, now) {
  const { state, confirmed, departed, arrival, stops } = flightStatus(flight, now);
  if (confirmed || flight.status === 'Canceled') return DAY;
  const untilDeparture = Date.parse(stops[0].expected) - now;
  if (state !== 'enroute' && untilDeparture > DAY) return 12 * HOUR;
  if (state !== 'enroute' && untilDeparture > 3 * HOUR) return 2 * HOUR;
  if (untilDeparture > 0) return 30 * MINUTE;
  const untilArrival = Date.parse(arrival) - now;
  if (untilArrival < -3 * HOUR) return 6 * HOUR;
  if (departed && untilArrival > 3 * HOUR) return HOUR;
  return untilArrival > HOUR ? 20 * MINUTE : 10 * MINUTE;
}

// ---- Share tokens ------------------------------------------------------

export function encodeFlightToken(query, flight) {
  const row = [2, query.number, query.date, flight.from.code, flight.to.code, flight.from.scheduled, flight.to.name];
  return Buffer.from(JSON.stringify(row)).toString('base64url');
}

export function decodeFlightToken(token) {
  let row;
  try { row = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8')); } catch { return null; }
  if (!Array.isArray(row) || row.length !== 7 || row[0] !== 2) return null;
  const [, number, date, from, to, scheduled, toName] = row;
  if (![from, to, scheduled, toName].every((s) => typeof s === 'string' && s && s.length <= 100)) return null;
  if (flightNumber(number) !== number || !/^\d{4}-\d\d-\d\d$/.test(date)) return null;
  if (Number.isNaN(Date.parse(date)) || Number.isNaN(Date.parse(scheduled))) return null;
  return { number, date, from, to, scheduled, toName };
}

/** The shared flight among all flights with that number on that day. */
export function pickFlight(flights, shared) {
  const gap = (f) => Math.abs(Date.parse(f.from.scheduled) - Date.parse(shared.scheduled));
  const leaving = flights.filter((f) => f.from.code === shared.from).sort((a, b) => gap(a) - gap(b));
  // A diverted flight may already list its new destination.
  return leaving.find((f) => f.to.code === shared.to) ?? leaving.find((f) => f.status === 'Diverted') ?? null;
}

// ---- Client --------------------------------------------------------------

export function createFlights({ key = '', fetch = globalThis.fetch, now = Date.now, usage = createUsage({ now }), spacing = 1100 } = {}) {
  const cache = new Map();
  let queue = Promise.resolve();

  /** The free plan allows one request per second. */
  function inTurn(task) {
    const result = queue.then(task);
    queue = result.catch(() => {}).then(() => new Promise((done) => { setTimeout(done, spacing); }));
    return result;
  }

  async function request(number, date) {
    // If the count cannot be read or saved, make no request rather than risk going over the plan.
    try { usage.take(); } catch (error) { throw new FlightError(error.message, error.limit ? 429 : 502); }
    let res;
    try {
      res = await fetch(`https://${HOST}/flights/number/${number}/${date}?dateLocalRole=Departure`, {
        headers: { 'X-RapidAPI-Key': key, 'X-RapidAPI-Host': HOST },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new FlightError(`no response: ${error.cause?.code ?? error.name}`);
    }
    if (res.status === 204 || res.status === 404) return [];
    if (!res.ok) throw new FlightError(`status ${res.status}`, res.status);
    return (await res.json()).map(toFlight).filter((f) => f.from.scheduled && f.to.scheduled);
  }

  /**
   * Every flight with this number leaving on this local date, with the time it was fetched.
   * `allow` is asked before a new lookup, so a visitor over their limit only gets known data.
   */
  function find(number, date, allow = () => true) {
    if (!key) throw new FlightError('no API key', 503);
    const id = `${number}|${date}`;
    const entry = cache.get(id) ?? { flights: null, fetchedAt: null, expires: 0, loading: null };
    if (entry.loading) return entry.loading;
    if (now() < entry.expires) {
      return entry.flights ? Promise.resolve(entry) : Promise.reject(entry.error);
    }
    if (!allow()) {
      if (entry.flights) return Promise.resolve(entry);
      throw new FlightError('visitor limit reached', 429);
    }
    cache.delete(id);
    cache.set(id, entry);
    if (cache.size > 300) cache.delete(cache.keys().next().value);

    entry.loading = inTurn(() => request(number, date)).then((flights) => {
      entry.flights = flights;
      entry.fetchedAt = new Date(now()).toISOString();
      entry.expires = now() + (flights.length ? Math.min(...flights.map((f) => refreshAfter(f, now()))) : HOUR);
      return entry;
    }, (error) => {
      // Older data with its age shown beats an error page; wait before trying again.
      entry.error = error;
      entry.expires = now() + 2 * MINUTE;
      console.warn(`AeroDataBox: ${error.message}`);
      if (entry.flights) return entry;
      throw error;
    }).finally(() => { entry.loading = null; });
    return entry.loading;
  }

  return { find };
}
