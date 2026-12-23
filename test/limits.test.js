import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.js';
import { createFlights } from '../flights.js';
import { createTraffic, visitorKey } from '../limits.js';

test('visitor keys group one IPv6 connection and keep others apart', () => {
  assert.equal(visitorKey('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(visitorKey('2a02:8108:0:1::5'), visitorKey('2a02:8108:0000:0001:ffff:1:2:3'));
  assert.equal(visitorKey('2a02:8108::5'), '2a02:8108:0:0');
  assert.notEqual(visitorKey('2a02:8108:0:1::5'), visitorKey('2a02:8108:0:2::5'));
});

test('the traffic count survives restarts and starts again each month', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'track-me-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'traffic.json');
  const clock = { now: Date.parse('2026-12-31T23:00:00Z') };
  const open = () => createTraffic({ file, maxGB: 0.00001, now: () => clock.now });
  const first = open();
  first.add(8000);
  assert.equal(first.exceeded(), false);
  first.save();
  const second = open();
  second.add(0);
  assert.equal(second.exceeded(), true);
  second.save();
  assert.equal(open().exceeded(), true);
  clock.now += 2 * 3_600_000;
  assert.equal(open().exceeded(), false);
  assert.equal(second.exceeded(), false);
  writeFileSync(file, 'broken');
  assert.equal(open().exceeded(), false);
});

async function start(t, options = {}) {
  const world = { lookups: 0 };
  const stop = (iata, utc) => ({ airport: { iata, name: iata, timeZone: 'Europe/Berlin' }, scheduledTime: { utc } });
  const clock = { now: Date.parse('2026-12-24T08:00:00Z') };
  const now = () => clock.now;
  const flights = createFlights({ key: 'k', now, spacing: 0, fetch: async () => {
    world.lookups++;
    return Response.json([{ number: 'LH 1', status: 'Expected', departure: stop('MUC', '2026-12-24 09:00Z'), arrival: stop('BER', '2026-12-24 10:00Z') }]);
  } });
  const app = createApp({ transitous: {}, flights, now, behindFly: true, ...options });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const get = async (path, ip = '1.1.1.1') => {
    const res = await fetch(`http://127.0.0.1:${app.address().port}${path}`, { headers: { 'Fly-Client-IP': ip } });
    const text = await res.text();
    return { status: res.status, text };
  };
  const search = (n, ip) => get(`/api/flights?number=LH${n}&date=2026-12-24`, ip);
  return { world, clock, get, search };
}

test('at the traffic limit everything pauses except the health check', async (t) => {
  const { get, search, world } = await start(t, { traffic: createTraffic({ maxGB: 0 }) });
  assert.equal((await get('/health')).status, 200);
  for (const path of ['/', '/style.css', '/t/abc']) assert.equal((await get(path)).status, 503);
  assert.equal((await search(1)).status, 503);
  assert.equal(world.lookups, 0);
});

test('one visitor cannot use up the flight lookups for everyone', async (t) => {
  const { world, clock, get, search } = await start(t, { flightLookupsPerDay: 2 });
  const { token } = JSON.parse((await search(1)).text).flights[0];
  await search(2);
  assert.equal((await search(3)).status, 429);
  assert.equal((await search(1)).status, 200, 'known flights stay available');
  assert.equal((await search(3, '2.2.2.2')).status, 200, 'and others are not affected');
  assert.equal(world.lookups, 3);
  clock.now += 31 * 60_000;
  const old = JSON.parse((await get(`/api/track?t=${token}`)).text);
  assert.equal(old.fetchedAt, '2026-12-24T08:00:00.000Z', 'over the limit, older data is shown');
  const fresh = JSON.parse((await get(`/api/track?t=${token}`, '2.2.2.2')).text);
  assert.equal(fresh.fetchedAt, '2026-12-24T08:31:00.000Z');
  clock.now += 86_400_000;
  assert.equal((await search(4)).status, 200, 'the limit resets after a day');
});

test('limits requests per minute, and only trusts the visitor header behind Fly.io', async (t) => {
  const fly = await start(t, { requestsPerMinute: 2 });
  assert.deepEqual([(await fly.get('/')).status, (await fly.get('/')).status, (await fly.get('/')).status], [200, 200, 429]);
  assert.equal((await fly.get('/', '2.2.2.2')).status, 200);
  fly.clock.now += 60_000;
  assert.equal((await fly.get('/')).status, 200);
  const plain = await start(t, { requestsPerMinute: 1, behindFly: false });
  await plain.get('/', '3.3.3.3');
  assert.equal((await plain.get('/', '4.4.4.4')).status, 429, 'a made-up header does not help');
});
