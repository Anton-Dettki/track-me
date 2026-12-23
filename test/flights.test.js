import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.js';
import { createUsage } from '../usage.js';
import {
  createFlights, decodeFlightToken, encodeFlightToken, flightNumber, flightStatus, pickFlight, refreshAfter, toFlight,
} from '../flights.js';

const airport = (iata, municipalityName, timeZone) => ({ iata, municipalityName, timeZone, name: municipalityName });
const time = (hhmm) => ({ utc: `2026-12-24 ${hhmm}Z`, local: 'unused' });
const raw = (extra = {}, dep = {}, arr = {}) => ({
  number: 'LH 2034', status: 'Expected', airline: { name: 'Lufthansa' },
  departure: { airport: airport('MUC', 'Munich', 'Europe/Berlin'), scheduledTime: time('09:00'), quality: ['Basic'], ...dep },
  arrival: { airport: airport('BER', 'Berlin', 'Europe/Berlin'), scheduledTime: time('10:10'), quality: ['Basic'], ...arr },
  ...extra,
});
const at = (hhmm) => Date.parse(`2026-12-24T${hhmm}:00Z`);
const status = (flight, hhmm) => flightStatus(toFlight(flight), at(hhmm));

test('reads flight numbers as people write them', () => {
  const good = { 'lh 2034': 'LH2034', 'LH-2034': 'LH2034', 'DLH2034': 'DLH2034', '4U 12': '4U12', 'U2 0815': 'U2815', 'BA12A': 'BA12A' };
  for (const [text, expected] of Object.entries(good)) assert.equal(flightNumber(text), expected, text);
  for (const text of ['', null, 'LH', '2034', 'LH0', 'LH20345', '../x', 'LH 2034/..']) assert.equal(flightNumber(text), null, text);
});

test('uses live arrival times', () => {
  const s = status(raw({ status: 'EnRoute' }, { revisedTime: time('09:20') }, { revisedTime: time('10:25'), gate: 'B4' }), '09:40');
  assert.deepEqual([s.state, s.live, s.estimated, s.delay, s.confirmed], ['enroute', true, false, 15, false]);
  assert.equal(s.arrivesAt.gate, 'B4');
  assert.equal(s.stops[1].name, 'Berlin (BER)');
});

test('names airports so that people recognise them', () => {
  const jnb = { iata: 'JNB', name: "Jo'anna Johannesburg OR Tambo", municipalityName: "Jo'anna", timeZone: 'Africa/Johannesburg' };
  assert.equal(toFlight(raw({}, {}, { airport: jnb })).to.name, "Jo'anna Johannesburg OR Tambo (JNB)");
});

test('estimates the arrival from a late start when the destination has no live data', () => {
  const s = status(raw({ status: 'Departed' }, { revisedTime: time('09:45') }), '09:50');
  assert.deepEqual([s.live, s.estimated, s.delay, s.arrival], [false, true, 45, '2026-12-24T10:55:00.000Z']);
  const early = status(raw({}, { revisedTime: time('08:55') }), '08:00');
  assert.deepEqual([early.estimated, early.delay], [false, 0]);
});

test('only says a flight has arrived for sure when it has landed', () => {
  assert.deepEqual([status(raw(), '10:30').state, status(raw(), '10:30').confirmed], ['arrived', false]);
  const landed = status(raw({ status: 'Arrived' }, {}, { revisedTime: time('10:05') }), '10:01');
  assert.deepEqual([landed.state, landed.confirmed], ['arrived', true]);
});

test('a late flight still at the gate has not left', () => {
  assert.equal(status(raw({ status: 'Delayed' }, { revisedTime: time('10:00') }), '09:30').state, 'before');
});

test('reports cancelled and diverted flights', () => {
  for (const [name, reason] of [['Canceled', 'flight'], ['CanceledUncertain', 'uncertain'], ['Diverted', 'diverted']]) {
    const s = status(raw({ status: name }), '08:00');
    assert.deepEqual([s.state, s.reason], ['cancelled', reason]);
  }
});

test('refreshes more often as the arrival gets closer', () => {
  const minutes = (hhmm, flight = raw(), day = 0) => refreshAfter(toFlight(flight), at(hhmm) - day * 86_400_000) / 60_000;
  assert.equal(minutes('09:00', raw(), 5), 720);
  assert.equal(minutes('02:00'), 120);
  assert.equal(minutes('08:00'), 30);
  assert.equal(minutes('09:05'), 20);
  assert.equal(minutes('09:30'), 10);
  assert.equal(minutes('10:30', raw({ status: 'Arrived' })), 1440);
  const long = (status) => raw({ status }, {}, { scheduledTime: time('20:00') });
  assert.equal(minutes('09:30', long('EnRoute')), 60);
  assert.equal(minutes('09:30', long('GateClosed')), 20, 'takeoff is still to come');
  assert.equal(minutes('17:30', long('EnRoute')), 20);
});

test('flight tokens round trip, reject junk and pick the right flight', () => {
  const flight = toFlight(raw());
  const token = encodeFlightToken({ number: 'LH2034', date: '2026-12-24' }, flight);
  const shared = decodeFlightToken(token);
  assert.deepEqual([shared.number, shared.from, shared.to, shared.toName], ['LH2034', 'MUC', 'BER', 'Berlin (BER)']);
  for (const row of [[1], [2, '../x', '2026-12-24', 'a', 'b', '2026-12-24', 'c'], [2, 'LH2034', '2026-99-99', 'a', 'b', '2026-12-24', 'c']]) {
    assert.equal(decodeFlightToken(Buffer.from(JSON.stringify(row)).toString('base64url')), null);
  }
  const onward = toFlight(raw({}, { airport: airport('BER', 'Berlin', 'Europe/Berlin') }, { airport: airport('HEL', 'Helsinki', 'Europe/Helsinki') }));
  assert.equal(pickFlight([onward, flight], shared), flight);
  assert.equal(pickFlight([onward], shared), null);
  const diverted = toFlight(raw({ status: 'Diverted' }, {}, { airport: airport('LEJ', 'Leipzig', 'Europe/Berlin') }));
  assert.equal(pickFlight([diverted], shared), diverted);
});

async function start(t, options = {}) {
  const world = { calls: [], reply: () => Response.json([raw()]) };
  const clock = { now: at('08:00') };
  const now = () => clock.now;
  const fetch = async (url, init) => { world.calls.push({ url, init }); return world.reply(); };
  const app = createApp({ transitous: {}, flights: createFlights({ key: 'k', fetch, now, spacing: 0, ...options }), now });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const get = async (path, params) => {
    const res = await globalThis.fetch(`http://127.0.0.1:${app.address().port}${path}?${new URLSearchParams(params)}`);
    return { status: res.status, body: await res.json() };
  };
  const search = (number = 'lh 2034') => get('/api/flights', { number, date: '2026-12-24' });
  return { world, clock, get, search };
}

test('search, share and follow a flight with a single lookup', async (t) => {
  const { world, get, search } = await start(t);
  const { body } = await search();
  assert.equal(body.flights[0].from, 'Munich (MUC)');
  const followed = await Promise.all(Array.from({ length: 10 }, () => get('/api/track', { t: body.flights[0].token })));
  assert.ok(followed.every((r) => r.status === 200 && r.body.kind === 'flight' && r.body.state === 'before'));
  assert.equal(world.calls.length, 1);
  assert.equal(world.calls[0].url, 'https://aerodatabox.p.rapidapi.com/flights/number/LH2034/2026-12-24?dateLocalRole=Departure');
  assert.equal(world.calls[0].init.headers['X-RapidAPI-Key'], 'k');
});

test('keeps showing older data while the source fails, without hammering it', async (t) => {
  const { world, clock, get, search } = await start(t);
  const { token } = (await search()).body.flights[0];
  world.reply = () => new Response('', { status: 500 });
  clock.now += 31 * 60_000;
  const first = await get('/api/track', { t: token });
  assert.equal(first.status, 200);
  assert.equal(first.body.fetchedAt, '2026-12-24T08:00:00.000Z');
  await get('/api/track', { t: token });
  assert.equal(world.calls.length, 2);
});

test('explains unknown flights, limits and a missing key', async (t) => {
  const { world, search } = await start(t, { usage: createUsage({ maxPerDay: 2 }) });
  world.reply = () => new Response(null, { status: 204 });
  assert.deepEqual((await search()).body, { flights: [] });
  world.reply = () => new Response('', { status: 429 });
  assert.equal((await search('LH1')).status, 429);
  assert.equal((await search('LH2')).status, 429);
  assert.equal(world.calls.length, 2, 'the daily cap stops the third lookup');
  assert.equal((await search('nonsense')).status, 400);
  const missing = await start(t, { key: '' });
  const reply = await missing.search();
  assert.equal(reply.status, 503);
  assert.match(reply.body.error, /not set up/);
});

function usageFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'track-me-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return join(dir, 'usage.json');
}

test('the monthly cap survives restarts and covers any 31 days', (t) => {
  const file = usageFile(t);
  let day = 0;
  const now = () => Date.parse('2026-12-20T12:00:00Z') + day * 86_400_000;
  const restart = () => createUsage({ file, maxPerDay: 3, maxPerMonth: 5, now });
  for (let i = 0; i < 3; i++) restart().take();
  assert.throws(() => restart().take(), /daily limit/);
  day = 15; // a new calendar month does not start a new count
  restart().take();
  restart().take();
  assert.throws(() => restart().take(), /monthly limit/);
  day = 30;
  assert.throws(() => restart().take(), /monthly limit/);
  day = 31; // the first three drop out
  for (let i = 0; i < 3; i++) restart().take();
  assert.throws(() => restart().take(), /monthly limit/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { '2027-01-04': 2, '2027-01-20': 3 });
});

test('at the cap, open pages keep the last known times', async (t) => {
  const { world, clock, get, search } = await start(t, { usage: createUsage({ maxPerMonth: 1 }) });
  const { token } = (await search()).body.flights[0];
  clock.now += 31 * 60_000;
  const { status: code, body } = await get('/api/track', { t: token });
  assert.deepEqual([code, body.fetchedAt], [200, '2026-12-24T08:00:00.000Z']);
  assert.equal((await search('LH1')).status, 429);
  assert.equal(world.calls.length, 1);
});

test('makes no request when the count is damaged or cannot be saved', async (t) => {
  const file = usageFile(t);
  for (const content of ['{oops', '[]', '{"2026-12-24":"many"}']) {
    writeFileSync(file, content);
    const { world, search } = await start(t, { usage: createUsage({ file }) });
    assert.equal((await search()).status, 502, content);
    assert.equal(world.calls.length, 0);
  }
  const { world, search } = await start(t, { usage: createUsage({ file: join(file, 'missing', 'usage.json') }) });
  assert.equal((await search()).status, 502);
  assert.equal(world.calls.length, 0);
});
