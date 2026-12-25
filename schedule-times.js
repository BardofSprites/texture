// When a scheduled task runs: pure functions of the time given to them, used by the scheduler (schedule.cjs) and by the
// page (scheduled.js, for the next run it shows while you pick a time).
//
// when is one of:
//   { type: 'once', at }            at: the moment, in ms
//   { type: 'daily', time }         time: 'HH:MM' on the clock of the task's time zone
//   { type: 'days', days, time }    days: 0 (Sunday) to 6
//   { type: 'hours', every, from }  every so many hours, counted from a moment (real hours, whatever the clocks do)
// A time of day belongs to a time zone (IANA name), the one you were in when you picked it: a server's own is often UTC.
(root => {
  const hour = 3_600_000, day = 24 * hour;
  const formats = new Map();
  function format(zone) {
    if (!formats.has(zone)) formats.set(zone, new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }));
    return formats.get(zone);
  }
  const validZone = zone => { if (typeof zone !== 'string' || !zone || zone.length > 100) return false; try { format(zone); return true; } catch { return false; } };
  // What a zone's clock shows at a moment, written as if it were UTC.
  function wallAt(t, zone) {
    const p = Object.fromEntries(format(zone).formatToParts(t).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  }
  const offset = (t, zone) => wallAt(t, zone) - Math.floor(t / 1000) * 1000;
  // The moment a zone's clock shows wall. When the clocks go back it shows it twice: the first one counts. When they go
  // forward it may skip it: then as much later as they moved (02:30 becomes 03:30).
  function momentOf(wall, zone) {
    const before = offset(wall - day, zone), after = offset(wall + day, zone);
    for (const o of [before, after]) if (offset(wall - o, zone) === o) return wall - o;
    return wall - before;
  }

  // The first run after a moment, or null when there is none.
  function nextRun(when, after, zone) {
    if (when.type === 'once') return when.at > after ? when.at : null;
    if (when.type === 'hours') return when.from + (Math.floor((after - when.from) / (when.every * hour)) + 1) * when.every * hour;
    const today = new Date(wallAt(after, zone)), [h, m] = when.time.split(':').map(Number);
    for (let i = 0; i < 9; i++) {
      const wall = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i, h, m);
      if (when.type === 'days' && !when.days.includes(new Date(wall).getUTCDay())) continue;
      const t = momentOf(wall, zone);
      if (t > after) return t;
    }
    return null;
  }
  // A saved next run, checked against the clock. One run ahead of what the clock says is fine: the clock went back a
  // little after a run, which must not happen again. Further ahead, it was set by a clock that was wrong.
  function checkNext(next, when, now, zone) {
    if (when.type === 'once') return next;
    const first = nextRun(when, now, zone);
    return next > nextRun(when, first, zone) ? first : next;
  }

  // A when as a page sent it, with only what belongs in it. Throws what is wrong with it.
  function cleanWhen(when, now) {
    const { type, at, time, days, every, from } = when ?? {};
    if (type === 'once') {
      if (!Number.isFinite(at) || at > now + 10 * 366 * day) throw Error('Pick a date and time.');
      return { type, at };
    }
    if (type === 'hours') {
      if (!Number.isInteger(every) || every < 1 || every > 720) throw Error('Pick a number of hours, from 1 to 720.');
      return { type, every, from: Number.isFinite(from) && from <= now ? from : now };
    }
    if (type !== 'daily' && type !== 'days') throw Error('Pick when it runs.');
    if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Error('Pick a time.');
    if (type === 'daily') return { type, time };
    const picked = Array.isArray(days) ? [0, 1, 2, 3, 4, 5, 6].filter(d => days.includes(d)) : [];
    if (!picked.length) throw Error('Pick at least one day.');
    return { type, days: picked, time };
  }

  const times = { nextRun, checkNext, cleanWhen, validZone, momentOf };
  if (typeof module !== 'undefined') module.exports = times; else root.scheduleTimes = times;
})(globalThis);
