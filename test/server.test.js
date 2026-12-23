import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../server.js';
import { createTransitous } from '../transitous.js';

const NOW = Date.parse('2026-12-23T21:00:00Z');
const place = (name, lat, lon, times) => ({ name, lat, lon, tz: 'Europe/Berlin', track: '1', cancelled: false, ...times });
const munich = place('München Hbf', 48.14, 11.557, { scheduledDeparture: '2026-12-23T20:49:00Z', departure: '2026-12-23T20:52:00Z' });
const stuttgart = place('Hauptbahnhof', 48.785, 9.183, {
  scheduledArrival: '2026-12-23T22:42:00Z', arrival: '2026-12-23T22:44:00Z', arrivalTimestampReason: 'PREDICTED',
});

/** A stand-in for Transitous that knows one train under a changeable trip id. */
async function start(t, options = {}) {
  const world = { tripId: 'old', calls: [], down: false, name: 'ICE 1060' };
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/api/', '');
    world.calls.push({ path, params: searchParams, agent: init.headers['User-Agent'] });
    if (world.drops > 0) { world.drops--; throw new TypeError('fetch failed'); }
    if (world.down) return new Response('', { status: 503 });
    if (path === 'v1/reverse-geocode') return Response.json([{ name: 'x', areas: [{ name: 'Stuttgart', default: true }] }]);
    if (path === 'v6/stoptimes') {
      const from = Date.parse(searchParams.get('time'));
      const at = Date.parse(munich.scheduledDeparture);
      const hit = at >= from && at < from + searchParams.get('window') * 1000;
      return Response.json({ stopTimes: hit ? [{ tripId: world.tripId, displayName: world.name, tripShortName: world.name, place: munich, tripTo: stuttgart, realTime: true }] : [] });
    }
    if (path === 'v6/trip') {
      if (searchParams.get('tripId') !== world.tripId) return Response.json({ error: 'trip not found' }, { status: 404 });
      return Response.json({ legs: [{ displayName: world.name, tripShortName: world.name, realTime: true, from: munich, intermediateStops: [], to: stuttgart }] });
    }
    return Response.json([]);
  };
  const clock = { now: NOW };
  const now = () => clock.now;
  const app = createApp({ transitous: createTransitous({ fetch, now, ...options }), now });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const get = async (path, params = {}) => {
    const res = await globalThis.fetch(`http://127.0.0.1:${app.address().port}${path}?${new URLSearchParams(params)}`);
    const text = await res.text();
    return { status: res.status, body: res.headers.get('content-type').includes('json') ? JSON.parse(text) : text };
  };
  return { world, clock, get };
}

const day = { station: 's', date: '2026-12-23', tz: 'Europe/Berlin' };

async function share(get) {
  const { trains: [train] } = (await get('/api/departures', { ...day, train: 'ICE 1060' })).body;
  const { body } = await get('/api/stops', { trip: train.tripId, lat: train.lat, lon: train.lon, scheduled: train.scheduled });
  return body.stops[0].token;
}

test('search, share and follow a train', async (t) => {
  const { get, world } = await start(t, { contact: 'https://example.com' });
  const found = (await get('/api/departures', { ...day, train: '1060' })).body;
  assert.equal(found.total, 1);
  assert.equal(found.trains[0].headsign, 'Stuttgart Hauptbahnhof');
  const { body } = await get('/api/track', { t: await share(get) });
  assert.equal(body.state, 'enroute');
  assert.equal(body.delay, 2);
  assert.equal(body.stops.at(-1).name, 'Stuttgart Hauptbahnhof');
  assert.ok(world.calls.every((c) => c.agent === 'track-me/0.1 (+https://example.com)'));
});

test('an old link still works after the trip id changes', async (t) => {
  const { get, world, clock } = await start(t);
  const token = await share(get);
  world.tripId = 'new';
  clock.now += 60_000;
  const { status, body } = await get('/api/track', { t: token });
  assert.equal(status, 200);
  assert.equal(body.train, 'ICE 1060');
});

test('never shows a different train that reuses the trip id', async (t) => {
  const { get, world, clock } = await start(t);
  const token = await share(get);
  world.name = 'ICE 999';
  clock.now += 60_000;
  assert.equal((await get('/api/track', { t: token })).status, 404);
});

test('many viewers share one upstream request', async (t) => {
  const { get, world, clock } = await start(t);
  const token = await share(get);
  clock.now += 60_000;
  world.calls.length = 0;
  await Promise.all(Array.from({ length: 20 }, () => get('/api/track', { t: token })));
  assert.equal(world.calls.length, 1);
});

test('an outage gives a clear error and recovers', async (t) => {
  const { get, world, clock } = await start(t);
  const token = await share(get);
  clock.now += 60_000;
  world.down = true;
  const failed = await get('/api/track', { t: token });
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /not available right now/);
  world.down = false;
  assert.equal((await get('/api/track', { t: token })).status, 200);
});

test('joins the parts of a cross-border train', async (t) => {
  const time = (hhmm) => `2026-12-23T${hhmm}:00Z`;
  const muc = place('München Hbf', 48.14, 11.557, { scheduledDeparture: time('21:17'), departure: time('21:17') });
  const border = place('Freilassing', 47.837, 12.977, {});
  const vienna = place('Wien Hbf', 48.185, 16.376, {
    scheduledArrival: time('23:50'), arrival: time('23:55'), arrivalTimestampReason: 'PREDICTED' });
  const leaving = { ...border, scheduledDeparture: time('22:52'), departure: time('22:57') };
  const arriving = { ...border, scheduledArrival: time('22:50'), arrival: time('22:50') };
  const rj = { displayName: 'RJ 265', tripShortName: 'RJ 265', headsign: 'Wien Hbf' };
  const legs = {
    west: { ...rj, realTime: false, from: muc, to: arriving },
    east: { ...rj, realTime: true, from: leaving, to: vienna },
  };
  const calls = [];
  const fetch = async (url) => {
    const { pathname, searchParams } = new URL(url);
    calls.push(pathname);
    if (pathname.endsWith('/trip')) return Response.json({ legs: [legs[searchParams.get('tripId')]] });
    const row = (tripId, extra) => ({ tripId, ...rj, place: leaving, tripFrom: border, tripTo: vienna, ...extra });
    return Response.json({ stopTimes: [
      row('other-number', { tripShortName: 'RJ 999' }), row('passing-through', { tripFrom: muc }), row('east', {}),
    ] });
  };
  const clock = { now: NOW };
  const transitous = createTransitous({ fetch, now: () => clock.now });
  const trip = await transitous.trip('west');
  assert.deepEqual(trip.stops.map((s) => s.name), ['München Hbf', 'Freilassing', 'Wien Hbf']);
  assert.equal(trip.stops[1].scheduledArrival, time('22:50'));
  assert.equal(trip.stops[1].departure, time('22:57'));
  assert.equal(trip.stops[1].arrivalIsLive, false);
  assert.equal(trip.stops[2].arrivalIsLive, true);

  calls.length = 0;
  clock.now += 60_000;
  assert.equal((await transitous.trip('west')).stops.length, 3);
  assert.deepEqual(calls.filter((c) => c.endsWith('stoptimes')), [], 'the join itself is remembered');
});

test('a dropped connection is retried once', async (t) => {
  const { get, world } = await start(t);
  world.drops = 1;
  assert.equal((await get('/api/stations', { q: 'Ulm' })).status, 200);
  world.drops = 2;
  assert.equal((await get('/api/stations', { q: 'Bonn' })).status, 502);
  assert.equal(world.drops, 0);
});

test('caps requests to the data source', async (t) => {
  const { get, world } = await start(t, { maxPerMinute: 3 });
  assert.equal((await get('/api/departures', day)).status, 502);
  assert.equal(world.calls.length, 3);
});

test('rejects bad input and unknown paths', async (t) => {
  const { get, world } = await start(t);
  assert.equal((await get('/api/departures', { ...day, date: '2026-13-45' })).status, 400);
  assert.equal((await get('/api/departures', { ...day, date: '2031-01-01' })).status, 400);
  assert.equal((await get('/api/departures', { ...day, tz: 'Mars/Base' })).status, 400);
  assert.equal((await get('/api/departures', { ...day, station: '' })).status, 400);
  assert.equal((await get('/api/track', { t: 'junk' })).status, 400);
  assert.equal((await get('/server.js')).status, 404);
  assert.equal((await get('/t/../server.js')).status, 404);
  assert.equal(world.calls.length, 0);
});

test('serves the pages', async (t) => {
  const { get } = await start(t);
  assert.match((await get('/')).body, /Where do you get on/);
  assert.match((await get('/t/abc-_1')).body, /Looking up the journey/);
});
