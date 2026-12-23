// Hard limits that keep a public copy of the app cheap: monthly traffic and use per visitor.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const GB = 1e9;
const OVERHEAD = 1000; // rough size of headers and encryption for one answer

/** Counts bytes sent per calendar month (UTC), which is how Fly.io bills. */
export function createTraffic({ file = null, maxGB = 50, now = Date.now } = {}) {
  const month = () => new Date(now()).toISOString().slice(0, 7);
  let count = { month: month(), bytes: 0 };
  let changed = false;
  if (file) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof saved?.month !== 'string' || !(saved.bytes >= 0)) throw new Error('unexpected content');
      count = saved;
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn(`Traffic count starts at zero: ${error.message}`);
    }
  }
  function current() {
    if (count.month !== month()) count = { month: month(), bytes: 0 };
    return count;
  }
  return {
    add(bytes) { current().bytes += bytes + OVERHEAD; changed = true; },
    exceeded: () => current().bytes >= maxGB * GB,
    save() {
      if (!file || !changed) return;
      try {
        writeFileSync(`${file}.tmp`, JSON.stringify(count));
        renameSync(`${file}.tmp`, file);
        changed = false;
      } catch (error) {
        console.warn(`Cannot save the traffic count: ${error.message}`);
      }
    },
  };
}

/** Allows `max` uses per visitor in each period. Only kept in memory. */
export function createVisitorLimit({ max, period, now = Date.now }) {
  let started = now();
  let used = new Map();
  return function allow(visitor) {
    if (now() - started >= period) { started = now(); used = new Map(); }
    const n = used.get(visitor) ?? 0;
    if (n >= max) return false;
    used.set(visitor, n + 1);
    return true;
  };
}

/** One key per visitor. An IPv6 connection owns a whole /64 network, so only that part counts. */
export function visitorKey(address = '') {
  const ip = address.replace(/^::ffff:(?=\d+\.)/i, '');
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array(zeros).fill('0'), ...right].slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':');
}
