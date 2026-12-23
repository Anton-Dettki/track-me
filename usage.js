// Counts lookups per day and keeps the count on disk, so restarts do not reset the limits.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const DAY = 86_400_000;
const WINDOW = 31; // days; covers any billing month, whichever day it starts on

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Without a file the count only lives in memory. */
export function createUsage({ file = null, maxPerDay = 40, maxPerMonth = 180, now = Date.now } = {}) {
  let days = null;

  function load() {
    if (days) return;
    let saved = {};
    if (file) {
      try {
        saved = JSON.parse(readFileSync(file, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw new Error(`cannot read ${file}: ${error.message}`);
      }
      const valid = saved && typeof saved === 'object' && !Array.isArray(saved)
        && Object.values(saved).every((n) => Number.isInteger(n) && n >= 0);
      if (!valid) throw new Error(`${file} is damaged`);
    }
    days = saved;
  }

  /** Books one lookup. Throws, and books nothing, if a limit is reached or the count cannot be saved. */
  function take() {
    load();
    const today = dayOf(now());
    const oldest = dayOf(now() - (WINDOW - 1) * DAY);
    const recent = Object.fromEntries(Object.entries(days).filter(([day]) => day >= oldest));
    const total = Object.values(recent).reduce((sum, n) => sum + n, 0);
    if (total >= maxPerMonth) throw Object.assign(new Error(`monthly limit of ${maxPerMonth} reached`), { limit: true });
    if ((recent[today] ?? 0) >= maxPerDay) throw Object.assign(new Error(`daily limit of ${maxPerDay} reached`), { limit: true });
    recent[today] = (recent[today] ?? 0) + 1;
    if (file) {
      // Replace the file in one step, so a crash cannot leave half of it.
      writeFileSync(`${file}.tmp`, JSON.stringify(recent));
      renameSync(`${file}.tmp`, file);
    }
    days = recent;
  }

  return { take };
}
