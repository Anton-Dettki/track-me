// Pure logic: matching trains, share tokens and working out where a train is.

const MINUTE = 60_000;

/** Start of a calendar day (YYYY-MM-DD) in a time zone, as a UTC Date. */
export function startOfDay(date, tz) {
  const wall = Date.parse(`${date}T00:00:00Z`);
  let utc = wall;
  // The second pass corrects days on which the UTC offset changes.
  for (let i = 0; i < 2; i++) utc = wall - offsetAt(utc, tz);
  return new Date(utc);
}

function offsetAt(ms, tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(ms).map((p) => [p.type, p.value]),
  );
  const { year, month, day, hour, minute, second } = parts;
  return Date.UTC(year, month - 1, day, hour, minute, second) - ms;
}

export function nextDate(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** "RE2 (4870)" -> { kind: 're', line: '2', number: '4870' } */
function parseTrain({ name, number }) {
  const [, kind = '', line = ''] = /^\s*([a-zäöü]*)\s*0*(\d*)/i.exec(name ?? '') ?? [];
  const digits = /(\d+)\D*$/.exec(number || name || '')?.[1] ?? '';
  return { kind: kind.toLowerCase(), line, number: digits.replace(/^0+/, '') };
}

/** Trains matching what a person typed: "ICE 1060", "1060", "RE2" or "re 4870". */
export function matchTrains(trains, query) {
  const q = /^\s*([a-zäöü]*)[\s-]*0*(\d*)\s*$/i.exec(query ?? '');
  if (!q) return [];
  const kind = q[1].toLowerCase();
  const digits = q[2];
  if (!kind && !digits) return trains;
  const parsed = trains.map((train) => ({ train, ...parseTrain(train) }));
  const exact = parsed.filter((t) =>
    (!kind || t.kind === kind) && (!digits || t.line === digits || t.number === digits));
  // The same train can be sold under another category (RJ 265 / ICE 265).
  const found = exact.length || !digits ? exact : parsed.filter((t) => t.number === digits);
  return found.map((t) => t.train);
}

/** Some trains appear in several source feeds; keep the entry with live data. */
export function dedupeTrains(trains) {
  const best = new Map();
  for (const train of trains) {
    const key = /\d/.test(train.number ?? '')
      ? `${parseTrain(train).number}|${train.scheduled}|${train.headsign}` : train.tripId;
    const known = best.get(key);
    if (!known || (train.live && !known.live)) best.set(key, train);
  }
  return [...best.values()].sort((a, b) => a.scheduled.localeCompare(b.scheduled));
}

export function sameTrain(a, b) {
  const x = parseTrain(a);
  const y = parseTrain(b);
  return x.kind === y.kind && x.line === y.line && x.number === y.number;
}

/** Same trip number, whatever the category; lines without one never match. */
export function sameNumber(a, b) {
  const number = /\d/.test(a.number ?? '') && parseTrain(a).number;
  return Boolean(number) && /\d/.test(b.number ?? '') && number === parseTrain(b).number;
}

// ---- Share tokens ------------------------------------------------------
// Everything needed to follow a trip lives in the link, so there is no database.
// Position and time are included because trip ids change when timetables update.

export function encodeToken(t) {
  const row = [1, t.tripId, t.train, t.number, t.from.lat, t.from.lon, t.from.scheduled,
    t.to.lat, t.to.lon, t.to.name];
  return Buffer.from(JSON.stringify(row)).toString('base64url');
}

export function decodeToken(token) {
  let row;
  try { row = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8')); } catch { return null; }
  if (!Array.isArray(row) || row.length !== 10 || row[0] !== 1) return null;
  const [, tripId, train, number, fromLat, fromLon, scheduled, toLat, toLon, toName] = row;
  const text = [tripId, train, number, scheduled, toName].every((s) => typeof s === 'string' && s.length <= 300);
  const lat = [fromLat, toLat].every((n) => Number.isFinite(n) && Math.abs(n) <= 90);
  const lon = [fromLon, toLon].every((n) => Number.isFinite(n) && Math.abs(n) <= 180);
  if (!text || !lat || !lon || !tripId || Number.isNaN(Date.parse(scheduled))) return null;
  return {
    tripId, train, number,
    from: { lat: fromLat, lon: fromLon, scheduled },
    to: { lat: toLat, lon: toLon, name: toName },
  };
}

// ---- Following a trip --------------------------------------------------

export function distance(a, b) {
  const rad = Math.PI / 180;
  const x = (b.lon - a.lon) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.hypot(x, y) * 6_371_000;
}

const NEARBY = 1000; // metres; platforms of one station can be far apart

export function findBoarding(stops, from) {
  return stops.findIndex((s) =>
    s.scheduledDeparture && Date.parse(s.scheduledDeparture) === Date.parse(from.scheduled)
    && distance(s, from) < NEARBY);
}

export function findDestination(stops, boarding, to) {
  let best = -1;
  for (let i = boarding + 1; i < stops.length; i++) {
    if (distance(stops[i], to) >= NEARBY) continue;
    if (best < 0 || distance(stops[i], to) < distance(stops[best], to)) best = i;
  }
  return best;
}

export function delayMinutes(actual, scheduled) {
  if (!actual || !scheduled) return 0;
  return Math.round((Date.parse(actual) - Date.parse(scheduled)) / MINUTE);
}

/** Where the train is now, from the point of view of one passenger's journey. */
export function journeyStatus(trip, boarding, destination, now) {
  const from = trip.stops[boarding];
  const to = trip.stops[destination];
  const arrival = to.arrival ?? to.scheduledArrival;
  const departure = from.departure ?? from.scheduledDeparture;

  let state = 'enroute';
  let reason = null;
  if (trip.cancelled || from.cancelled || to.cancelled) {
    state = 'cancelled';
    reason = trip.cancelled ? 'train' : to.cancelled ? 'destination' : 'origin';
  } else if (now >= Date.parse(arrival)) state = 'arrived';
  else if (now < Date.parse(departure)) state = 'before';

  const stops = trip.stops.slice(boarding, destination + 1).map((s, i) => ({
    name: s.name,
    scheduled: i === 0 ? s.scheduledDeparture : s.scheduledArrival,
    expected: i === 0 ? departure : (s.arrival ?? s.scheduledArrival),
    track: s.track,
    cancelled: s.cancelled,
    tz: s.tz,
  }));

  return {
    kind: 'train',
    train: trip.name,
    operator: trip.operator,
    live: to.arrivalIsLive,
    confirmed: to.arrivalIsLive,
    state,
    reason,
    arrival,
    scheduledArrival: to.scheduledArrival,
    delay: delayMinutes(arrival, to.scheduledArrival),
    departureDelay: delayMinutes(departure, from.scheduledDeparture),
    track: to.track,
    trackChanged: Boolean(to.track && to.scheduledTrack && to.track !== to.scheduledTrack),
    tz: to.tz,
    stops,
  };
}
