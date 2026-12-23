import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTraffic, createVisitorLimit, visitorKey } from './limits.js';
import { createUsage } from './usage.js';
import { createTransitous, UpstreamError } from './transitous.js';
import {
  createFlights, decodeFlightToken, encodeFlightToken, FlightError, flightNumber, flightStatus, pickFlight,
} from './flights.js';
import {
  decodeToken, encodeToken, findBoarding, findDestination, journeyStatus, matchTrains, sameTrain,
} from './trains.js';

const FILES = {
  '/': ['index.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  '/search.js': ['search.js', 'text/javascript'],
  '/track.js': ['track.js', 'text/javascript'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function validZone(tz) {
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; }
}

export function createApp({
  transitous, flights = createFlights(), now = Date.now, traffic = createTraffic({ now }),
  behindFly = false, requestsPerMinute = 120, flightLookupsPerDay = 15,
}) {
  const allowRequest = createVisitorLimit({ max: requestsPerMinute, period: 60_000, now });
  const allowLookup = createVisitorLimit({ max: flightLookupsPerDay, period: 86_400_000, now });

  function checkDate(date, days) {
    const day = Date.parse(`${date}T00:00:00Z`);
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || Number.isNaN(day)) throw new HttpError(400, 'Pick a valid date.');
    if (Math.abs(day - now()) > days * 86_400_000) throw new HttpError(400, `Pick a date within the next ${days} days.`);
  }

  const api = {
    async '/api/stations'(q) {
      const text = (q.get('q') ?? '').trim().slice(0, 100);
      return text.length < 2 ? [] : transitous.stations(text);
    },

    async '/api/departures'(q) {
      const station = q.get('station') ?? '';
      const date = q.get('date') ?? '';
      const tz = q.get('tz') || 'Europe/Berlin';
      if (!station || station.length > 300) throw new HttpError(400, 'Pick a station from the list.');
      checkDate(date, 90);
      if (!validZone(tz)) throw new HttpError(400, 'Unknown time zone.');

      const query = (q.get('train') ?? '').trim();
      let trains = matchTrains(await transitous.departures(station, date, tz), query);
      // Without a train number, skip what has already left.
      if (!query) trains = trains.filter((t) => Date.parse(t.departure ?? t.scheduled) > now() - 5 * 60_000);
      return { total: trains.length, trains: await transitous.withFullHeadsigns(trains.slice(0, 40)) };
    },

    /** Stops after the boarding station, each with a ready-made share token. */
    async '/api/stops'(q) {
      const from = { lat: Number(q.get('lat')), lon: Number(q.get('lon')), scheduled: q.get('scheduled') ?? '' };
      const trip = await transitous.trip(q.get('trip') ?? '');
      const boarding = findBoarding(trip.stops, from);
      if (boarding < 0) throw new HttpError(404, 'This train no longer stops there at that time.');
      const start = trip.stops[boarding];
      return {
        train: trip.name,
        from: start.name,
        stops: trip.stops.slice(boarding + 1).map((s) => ({
          name: s.name,
          scheduled: s.scheduledArrival,
          expected: s.arrival,
          cancelled: s.cancelled,
          tz: s.tz,
          token: encodeToken({
            tripId: trip.tripId, train: trip.name, number: trip.number,
            from: { lat: start.lat, lon: start.lon, scheduled: start.scheduledDeparture },
            to: { lat: s.lat, lon: s.lon, name: s.name },
          }),
        })),
      };
    },

    async '/api/flights'(q, visitor) {
      const number = flightNumber(q.get('number'));
      const date = q.get('date') ?? '';
      if (!number) throw new HttpError(400, 'Enter a flight number such as LH 2034.');
      checkDate(date, 300);
      const found = await flights.find(number, date, () => allowLookup(visitor));
      return {
        flights: found.flights.map((f) => {
          const s = flightStatus(f, now());
          return {
            name: f.name,
            from: f.from.name,
            to: f.to.name,
            scheduled: f.from.scheduled,
            departure: s.stops[0].expected,
            tz: f.from.tz,
            live: Boolean(f.from.actual),
            cancelled: s.reason === 'flight',
            token: encodeFlightToken({ number, date }, f),
          };
        }),
      };
    },

    async '/api/track'(q, visitor) {
      const flight = decodeFlightToken(q.get('t'));
      if (flight) return trackFlight(flight, visitor);
      const shared = decodeToken(q.get('t'));
      if (!shared) throw new HttpError(400, 'This link is incomplete. Ask for it again.');
      const { trip, boarding } = await locate(shared);
      const destination = findDestination(trip.stops, boarding, shared.to);
      if (destination < 0) throw new HttpError(404, `${trip.name} no longer stops at ${shared.to.name}.`);
      return {
        ...journeyStatus(trip, boarding, destination, now()),
        now: new Date(now()).toISOString(),
        fetchedAt: trip.fetchedAt,
      };
    },
  };

  async function trackFlight(shared, visitor) {
    const found = await flights.find(shared.number, shared.date, () => allowLookup(visitor));
    const flight = pickFlight(found.flights, shared);
    if (!flight) throw new HttpError(404, `${shared.number} to ${shared.toName} is no longer in the flight data.`);
    return { ...flightStatus(flight, now()), now: new Date(now()).toISOString(), fetchedAt: found.fetchedAt };
  }

  /** Trip ids can vanish or be reused, so check that this is still the shared train. */
  async function locate(shared) {
    const attempt = async (tripId) => {
      const trip = await transitous.trip(tripId);
      const boarding = findBoarding(trip.stops, shared.from);
      const same = sameTrain(trip, { name: shared.train, number: shared.number });
      return boarding >= 0 && same ? { trip, boarding } : null;
    };
    try {
      const found = await attempt(shared.tripId);
      if (found) return found;
    } catch (error) {
      if (!(error instanceof UpstreamError) || ![400, 404, 422, 500].includes(error.status)) throw error;
    }
    const tripId = await transitous.findAgain(shared);
    const found = tripId && await attempt(tripId);
    if (!found) throw new HttpError(404, `${shared.train} is no longer in the timetable data.`);
    return found;
  }

  function explain(error) {
    if (error instanceof HttpError) return error;
    if (error instanceof FlightError) {
      if (error.status === 503) return { status: 503, message: 'Flights are not set up yet. The README explains how to add the free API key.' };
      if (error.status === 429) return { status: 429, message: 'The free flight lookups are used up for now. Try again later.' };
      return { status: 502, message: 'Flight data is not available right now. Try again in a few minutes.' };
    }
    if (error instanceof UpstreamError) {
      console.warn(`Transitous: ${error.message}`);
      return { status: 502, message: 'Live train data is not available right now. Try again in a minute.' };
    }
    console.error(error);
    return { status: 500, message: 'Something went wrong. Try again in a minute.' };
  }

  function send(res, status, type, body, cache = 'no-store') {
    res.writeHead(status, {
      'Content-Type': `${type}; charset=utf-8`,
      'Cache-Control': cache,
      'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(body);
    traffic.add(Buffer.byteLength(body));
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      // Lets the host see that the app runs, even while it is paused.
      if (url.pathname === '/health') return send(res, 200, 'text/plain', 'ok');
      if (traffic.exceeded()) return send(res, 503, 'text/plain', 'Track me is paused until next month.');
      // Only Fly.io's proxy can be trusted to name the visitor.
      const address = (behindFly && req.headers['fly-client-ip']) || req.socket.remoteAddress;
      const visitor = visitorKey(address);
      if (!allowRequest(visitor)) throw new HttpError(429, 'Too many requests. Wait a minute and try again.');
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      if (Object.hasOwn(api, url.pathname)) {
        return send(res, 200, 'application/json', JSON.stringify(await api[url.pathname](url.searchParams, visitor)));
      }
      const file = /^\/t\/[\w-]+$/.test(url.pathname) ? ['track.html', 'text/html']
        : Object.hasOwn(FILES, url.pathname) ? FILES[url.pathname] : null;
      if (!file) throw new HttpError(404, 'Page not found');
      send(res, 200, file[1], await readFile(new URL(`public/${file[0]}`, import.meta.url)), 'no-cache');
    } catch (error) {
      const { status, message } = explain(error);
      send(res, status, 'application/json', JSON.stringify({ error: message }));
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { process.loadEnvFile(fileURLToPath(new URL('.env', import.meta.url))); } catch { /* .env is optional */ }
  const contact = process.env.CONTACT_URL ?? '';
  if (!contact) console.warn('CONTACT_URL is not set. Transitous asks apps to send a contact address; set it before going public.');
  const key = process.env.FLIGHT_API_KEY ?? '';
  if (!key) console.warn('FLIGHT_API_KEY is not set, so only trains work. See README.md.');
  const maxPerMonth = Number(process.env.FLIGHT_LOOKUPS_PER_MONTH || 180);
  if (!Number.isInteger(maxPerMonth) || maxPerMonth < 0) throw new Error('FLIGHT_LOOKUPS_PER_MONTH must be a whole number.');
  const usage = createUsage({
    file: process.env.FLIGHT_USAGE_FILE || fileURLToPath(new URL('.flight-usage.json', import.meta.url)),
    maxPerMonth,
  });
  const maxGB = Number(process.env.MAX_TRAFFIC_GB || 50);
  if (!(maxGB >= 0)) throw new Error('MAX_TRAFFIC_GB must be a number.');
  const traffic = createTraffic({
    file: process.env.TRAFFIC_FILE || fileURLToPath(new URL('.traffic.json', import.meta.url)), maxGB,
  });
  setInterval(() => traffic.save(), 60_000).unref();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { traffic.save(); process.exit(0); });
  const port = Number(process.env.PORT ?? 3210);
  createApp({ transitous: createTransitous({ contact }), flights: createFlights({ key, usage }), traffic, behindFly: Boolean(process.env.FLY_APP_NAME) })
    .listen(port, () => console.log(`Track me is running at http://localhost:${port}`));
}
