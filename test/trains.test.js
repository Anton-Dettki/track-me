import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeToken, dedupeTrains, encodeToken, findBoarding, findDestination, journeyStatus, matchTrains, nextDate, startOfDay,
} from '../trains.js';

const trains = [
  { name: 'ICE 1060', number: 'ICE 1060' },
  { name: 'RE2 (4868)', number: '004868' },
  { name: 'RJ 265', number: 'RJ 265' },
  { name: 'IC 2060', number: 'IC 2060' },
];
const names = (query) => matchTrains(trains, query).map((t) => t.name);

test('matches the ways people write train numbers', () => {
  for (const q of ['ICE 1060', 'ice1060', '1060', ' ICE-1060 ']) assert.deepEqual(names(q), ['ICE 1060'], q);
  for (const q of ['RE2', 're 2', 'RE 4868', '4868']) assert.deepEqual(names(q), ['RE2 (4868)'], q);
});

test('does not confuse categories or partial numbers', () => {
  assert.deepEqual(names('IC'), ['IC 2060']);
  assert.deepEqual(names('106'), []);
  assert.deepEqual(names('no such train!'), []);
  assert.equal(names('').length, 4);
});

test('falls back to the number when the category differs', () => {
  assert.deepEqual(names('ICE 265'), ['RJ 265']);
});

test('days start at local midnight, also when clocks change', () => {
  const iso = (d) => startOfDay(d, 'Europe/Berlin').toISOString();
  assert.equal(iso('2026-12-24'), '2026-12-23T23:00:00.000Z');
  assert.equal(iso('2026-03-29'), '2026-03-28T23:00:00.000Z');
  assert.equal(iso('2026-03-30'), '2026-03-29T22:00:00.000Z');
  assert.equal(iso('2026-10-25'), '2026-10-24T22:00:00.000Z');
  assert.equal(iso('2026-10-26'), '2026-10-25T23:00:00.000Z');
  assert.equal(nextDate('2026-12-31'), '2027-01-01');
});

test('merges duplicates from several feeds but keeps different trains', () => {
  const at = '2026-12-23T21:17:00Z';
  const out = dedupeTrains([
    { tripId: 'a', name: 'ICE 5', number: 'ICE 5', scheduled: at, headsign: 'Berlin', live: false },
    { tripId: 'b', name: 'ICE 5', number: 'ICE 5', scheduled: at, headsign: 'Berlin', live: true },
    { tripId: 'c', name: 'RE1', number: '', scheduled: at, headsign: 'North', live: false },
    { tripId: 'd', name: 'RE1', number: '', scheduled: at, headsign: 'North', live: false },
  ]);
  assert.deepEqual(out.map((t) => t.tripId).sort(), ['b', 'c', 'd']);
});

test('share tokens survive a round trip and reject junk', () => {
  const t = {
    tripId: 'x', train: 'ICE 1060', number: 'ICE 1060',
    from: { lat: 48.14, lon: 11.55, scheduled: '2026-12-23T20:49:00Z' }, to: { lat: 48.78, lon: 9.18, name: 'Köln Hbf' },
  };
  assert.deepEqual(decodeToken(encodeToken(t)), t);
  const junk = [null, '', 'abc', '%%%', Buffer.from('[1]').toString('base64url'),
    encodeToken({ ...t, to: { ...t.to, lat: 999 } }), encodeToken({ ...t, from: { ...t.from, scheduled: 'never' } })];
  for (const j of junk) assert.equal(decodeToken(j), null);
});

const at = (hhmm) => `2026-12-23T${hhmm}:00Z`;
const stop = (name, lat, planned, actual = planned, extra = {}) => ({
  name, lat, lon: 10, tz: 'Europe/Berlin', cancelled: false, track: '1', scheduledTrack: '1', arrivalIsLive: true,
  scheduledArrival: at(planned), arrival: at(actual), scheduledDeparture: at(planned), departure: at(actual), ...extra,
});
const trip = (extra = {}) => ({
  name: 'ICE 1', operator: 'DB', cancelled: false,
  stops: [stop('A', 48, '10:00'), stop('B', 49, '11:00', '11:03'), stop('C', 50, '12:00', '12:07'), stop('D', 51, '13:00')], ...extra,
});
const status = (t, time) => journeyStatus(t, 1, 2, Date.parse(at(time)));

test('finds the boarding stop and destination', () => {
  const { stops } = trip();
  const boarding = findBoarding(stops, { lat: 49.001, lon: 10, scheduled: '2026-12-23T11:00:00.000Z' });
  assert.equal(boarding, 1);
  assert.equal(findBoarding(stops, { lat: 49, lon: 10, scheduled: at('11:01') }), -1);
  assert.equal(findDestination(stops, boarding, stops[2]), 2);
  assert.equal(findDestination(stops, boarding, stops[0]), -1, 'never a stop before boarding');
});

test('reports each stage of the journey', () => {
  assert.equal(status(trip(), '11:02').state, 'before');
  assert.equal(status(trip(), '11:03').state, 'enroute');
  assert.equal(status(trip(), '12:06').state, 'enroute');
  assert.equal(status(trip(), '12:07').state, 'arrived');
  const s = status(trip(), '11:30');
  assert.equal(s.delay, 7);
  assert.equal(s.live, true);
  assert.deepEqual(s.stops.map((x) => x.name), ['B', 'C']);
});

test('reports cancelled trains and stops', () => {
  assert.equal(status(trip({ cancelled: true }), '11:30').reason, 'train');
  const noC = trip();
  noC.stops[2].cancelled = true;
  assert.deepEqual([status(noC, '11:30').state, status(noC, '11:30').reason], ['cancelled', 'destination']);
});

test('is not live when the destination time is only the timetable', () => {
  const t = trip();
  t.stops[2].arrivalIsLive = false;
  assert.equal(status(t, '11:30').live, false);
});
