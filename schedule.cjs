// Scheduled tasks: a prompt run in a project at set times, each run an ordinary chat named after the task.
// backend.cjs has one scheduler; it works while its process does (always on a server, while Texture is open elsewhere).
//
// The tasks are in schedule.json in Texture's data folder, which is the truth: every change reads it, changes it and
// writes it back under a lock, so several Texture processes can share it. A run is claimed there, with the next run's
// time already set, before it starts. So a restart or another process never runs it again, and however many runs were
// missed meanwhile, the one late claim stands for all of them.
const { randomUUID } = require('node:crypto');
const { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { hostname } = require('node:os');
const { dirname } = require('node:path');
const { nextRun, checkNext, cleanWhen, validZone } = require('./schedule-times.js');

const checkEvery = 15_000;
const beatEvery = 30_000;   // how often a process says in the file that its runs are still going
const deadAfter = 120_000;  // and how long another one waits, hearing nothing, before it takes a run for dead
const atOnce = 2;           // runs at a time: the others wait, so waking up doesn't start them all together
const maxFailures = 3;      // in a row, and the task is paused
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// run(task, { onSession }): does one run; resolves { status: 'ok' | 'failed' | 'stopped' | 'interrupted', error, declined, session }.
// checkFolder(cwd): throws unless tasks may run there. onChange(): the tasks changed. now, mono: the clocks (mono, in ms,
// never jumps).
function createScheduler({ file, run, checkFolder = () => {}, onChange = () => {}, now = Date.now, mono = () => performance.now(),
  owner = hostname() + ':' + process.pid + ':' + randomUUID() }) {
  const lock = file + '.lock';
  const running = new Map(); // this process's runs: run id -> { taskId, done }
  const heard = new Map();   // other processes' runs: run id -> { beat, at }, when their beat last changed
  let timer, stopped = true, shown = null, beatAt = 0, ticking = null;

  const readText = path => { try { return readFileSync(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
  function read() {
    const text = readText(file);
    if (text === null) return { tasks: [] };
    let data;
    try { data = JSON.parse(text); } catch {}
    if (!Array.isArray(data?.tasks)) throw Error('The scheduled tasks could not be read: ' + file + ' is damaged.');
    return data;
  }
  // The lock is held only while the file is read and written, which is done in one go. One left by a process that died
  // is recognized by staying the same, not by its age, as the clock may have changed.
  function tryLock() {
    const token = owner + ':' + randomUUID();
    try { writeFileSync(lock, token, { flag: 'wx', mode: 0o600 }); return token; }
    catch (error) { if (error.code === 'EEXIST') return null; throw error; }
  }
  const unlock = token => { if (readText(lock) === token) rmSync(lock, { force: true }); };
  function breakLock(holder) {
    const aside = lock + '.' + randomUUID();
    try { renameSync(lock, aside); } catch { return; } // another process did
    try { if (readText(aside) !== holder) linkSync(aside, lock); } catch {} // not the one left behind: put it back
    rmSync(aside, { force: true });
  }
  function applyChange(token, fn) {
    let result, changed;
    try {
      const data = read(), before = JSON.stringify(data);
      result = fn(data);
      changed = JSON.stringify(data) !== before;
      if (changed) {
        const text = JSON.stringify(data, null, 2);
        writeFileSync(file + '.new', text, { mode: 0o600 });
        renameSync(file + '.new', file);
        shown = text;
      }
    } finally { unlock(token); }
    if (changed) onChange();
    return result;
  }
  async function change(fn) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    let token, holder, since;
    while (!(token = tryLock())) {
      const current = readText(lock);
      if (current !== holder) { holder = current; since = performance.now(); }
      else if (current !== null && performance.now() - since > 3000) breakLock(holder);
      await sleep(10 + Math.random() * 10);
    }
    return applyChange(token, fn);
  }

  // Whether the process that has a run is gone: one on this machine by its process id, any other by its silence.
  function isDead({ id, owner: who, beat }) {
    if (who === owner) return !running.has(id);
    const [host, pid] = who.split(':');
    if (host === hostname()) {
      if (Number(pid) === process.pid) return true; // an earlier process that had this one's number
      try { process.kill(Number(pid), 0); } catch (error) { if (error.code === 'ESRCH') return true; }
    }
    const last = heard.get(id);
    if (last?.beat !== beat) { heard.set(id, { beat, at: mono() }); return false; }
    return mono() - last.at > deadAfter;
  }
  function end(task, { status, error, declined, session }) {
    if (session && !existsSync(session)) session = null; // Pi saves a chat from its first reply on
    task.last = { at: task.run.at, ended: now(), status, ...(error ? { error: String(error).slice(0, 500) } : {}), ...(declined ? { declined: String(declined).slice(0, 200) } : {}), ...(session ? { session } : {}) };
    task.run = null;
    if (status === 'stopped') return; // you did that
    task.fresh = true;
    if (session) task.unread = [...task.unread.filter(path => path !== session), session].slice(-20);
    if (status === 'ok') task.failures = 0;
    if (status === 'failed' && ++task.failures >= maxFailures && task.enabled) Object.assign(task, { enabled: false, paused: true, next: null });
  }
  const interrupted = { status: 'interrupted', error: 'Texture closed before it finished.' };
  function claim(task) {
    task.run = { id: randomUUID(), owner, beat: 0, at: now(), session: null };
    running.set(task.run.id, { taskId: task.id });
    return structuredClone(task);
  }
  function start(task) {
    const { id } = task.run;
    const onSession = session => change(({ tasks }) => { const mine = tasks.find(t => t.run?.id === id); if (mine) mine.run.session = session; }).then(onChange);
    running.get(id).done = Promise.resolve().then(() => run(task, { onSession: session => { onSession(session).catch(error => console.error(error)); } }))
      .catch(error => ({ status: 'failed', error: error?.message ?? String(error) }))
      .then(result => change(({ tasks }) => { const mine = tasks.find(t => t.run?.id === id); if (mine) end(mine, result); }))
      .catch(error => console.error(error))
      .finally(() => running.delete(id));
  }

  async function check() {
    // Another process changed the tasks: the pages here show it too.
    const text = readText(file);
    if (text === null) return;
    if (text !== shown) { shown = text; onChange(); }
    if (!read().tasks.some(task => task.enabled || task.run)) return;
    const beat = running.size > 0 && mono() - beatAt >= beatEvery;
    if (beat) beatAt = mono();
    const claimed = [];
    try {
      await change(({ tasks }) => {
        claimed.length = 0;
        for (const task of tasks) {
          if (task.run && isDead(task.run)) { heard.delete(task.run.id); end(task, { ...interrupted, session: task.run.session }); }
          if (task.run?.owner === owner && beat) task.run.beat++;
          if (!task.enabled || task.next === null) continue;
          task.next = checkNext(task.next, task.when, now(), task.zone);
          if (task.next > now()) continue;
          if (!task.run && running.size >= atOnce) continue; // still due when there is room
          const next = nextRun(task.when, now(), task.zone);
          const free = !task.run; // still running from last time: this run is skipped
          Object.assign(task, { next, ...(task.when.type === 'once' && free ? { enabled: false } : {}) });
          if (task.when.type === 'once' && !free) task.next = task.when.at; // the one time it has waits for that
          if (free) claimed.push(claim(task));
        }
      });
    } catch (error) { for (const task of claimed) running.delete(task.run.id); throw error; } // not written, so not claimed
    for (const task of claimed) start(task);
  }
  // Runs what is due. Called on a timer once started; tests call it themselves.
  function tick() { return ticking ??= check().finally(() => { ticking = null; }); }
  function plan() {
    clearTimeout(timer);
    if (stopped) return;
    let soonest = checkEvery;
    try { for (const { enabled, next } of read().tasks) if (enabled && next !== null) soonest = Math.min(soonest, next > now() ? Math.max(250, next - now()) : 2000); } catch {} // (due: waiting for a run to end)
    timer = setTimeout(() => tick().catch(error => console.error(error)).then(plan), soonest);
    timer.unref?.();
  }

  const find = (tasks, id) => { const task = tasks.find(t => t.id === id); if (!task) throw Error('That task is gone.'); return task; };
  const text = (value, max, problem) => { if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error(problem); return value.trim(); };
  function switchOn(task) {
    const next = nextRun(task.when, now(), task.zone);
    if (next === null) throw Error('That time has passed. Pick a new one.');
    Object.assign(task, { enabled: true, paused: false, failures: 0, next });
  }
  return {
    tick,
    start() { stopped = false; tick().catch(error => console.error(error)).then(plan); },
    // Texture is closing: its runs are marked as cut short there and then, as there is no time to wait for anything.
    stop() {
      stopped = true;
      clearTimeout(timer);
      if (!running.size) return;
      for (let i = 0; i < 1000; i++) {
        const token = tryLock();
        if (!token) continue;
        try { applyChange(token, ({ tasks }) => { for (const task of tasks) if (running.has(task.run?.id)) end(task, { ...interrupted, session: task.run.session }); }); }
        catch (error) { console.error(error); }
        return;
      }
    },
    list: () => read().tasks.map(({ run, ...task }) => ({ ...task, run: run && { at: run.at, session: run.session } })),
    // Adds a task (switched on), or changes the one with its id.
    save: async (fields = {}) => {
      const prompt = text(fields.prompt, 50_000, 'Write what Pi should do.');
      const name = text(fields.name || prompt.replace(/\s+/g, ' ').slice(0, 60), 100, 'That name is too long.');
      const when = cleanWhen(fields.when, now());
      if (!validZone(fields.zone)) throw Error('Unknown time zone.');
      const { provider, id: modelId, name: label } = fields.model ?? {};
      if (fields.model && ![provider, modelId].every(v => typeof v === 'string' && v && v.length <= 300)) throw Error('Unknown model.');
      const model = fields.model ? { provider, id: modelId, name: typeof label === 'string' ? label.slice(0, 300) : modelId } : null;
      if (typeof fields.cwd !== 'string') throw Error('Pick a project.');
      if (fields.id == null || !read().tasks.some(t => t.id === fields.id && t.cwd === fields.cwd)) await checkFolder(fields.cwd);
      const id = await change(({ tasks }) => {
        const common = { name, prompt, cwd: fields.cwd, model, when, zone: fields.zone };
        if (fields.id == null) {
          if (tasks.length >= 200) throw Error('There are too many tasks.');
          // chat: the saved chat a reminder comes back to; without it, each run is a chat of its own.
          const task = { id: randomUUID(), ...common, ...(typeof fields.chat === 'string' ? { chat: fields.chat } : {}), created: now(), enabled: false, paused: false, failures: 0, next: null, run: null, last: null, fresh: false, unread: [] };
          switchOn(task);
          tasks.push(task);
          return task.id;
        }
        const task = find(tasks, fields.id);
        const moved = JSON.stringify([task.when, task.zone]) !== JSON.stringify([when, fields.zone]);
        const over = task.when.type === 'once' && !task.enabled && task.when.at <= now(); // it had its one time
        Object.assign(task, common);
        if (moved && (task.enabled || over)) switchOn(task);
        return task.id;
      });
      if (!stopped) plan();
      return id;
    },
    switch: async (id, on) => {
      await change(({ tasks }) => {
        const task = find(tasks, id);
        if (on === true) { if (!task.enabled) switchOn(task); } else Object.assign(task, { enabled: false, paused: false, next: null });
      });
      if (!stopped) plan();
    },
    // Now, whether it is switched on or not; its times stay as they are.
    runNow: async id => {
      let claimed;
      try {
        await change(({ tasks }) => {
          const task = find(tasks, id);
          if (task.run && !isDead(task.run)) throw Error('It is already running.');
          claimed = claim(task);
        });
      } catch (error) { if (claimed) running.delete(claimed.run.id); throw error; }
      start(claimed);
    },
    // A run that is going on finishes: its chat is a chat like any other.
    remove: id => change(({ tasks }) => { tasks.splice(tasks.indexOf(find(tasks, id)), 1); }),
    // You opened a run's chat (path), or looked at the list.
    seen: path => change(({ tasks }) => { for (const task of tasks) if (path == null) task.fresh = false; else task.unread = task.unread.filter(p => p !== path); }),
    // The runs you haven't opened: session file -> whether it 'failed' or is 'done'.
    unread() {
      const marks = new Map();
      try { for (const task of read().tasks) for (const path of task.unread) marks.set(path, task.last?.session === path && task.last.status !== 'ok' ? 'failed' : 'done'); } catch {}
      return marks;
    },
    // For tests: every run of this process has ended.
    settled: () => Promise.all([...running.values()].map(entry => entry.done)),
  };
}

const minutes = 60_000;
const reminderText = task => 'Reminder: ' + task.prompt;
// One run, in a chat of its own with nobody there. openChat(cwd, onRecord, onEnd) starts Pi as for any chat (so a
// project Pi doesn't trust stays untrusted) and gives { send, release, stop }.
// Nobody can answer an extension's question, and "yes" is not Texture's to say: each is declined at once, as closing
// it would, and the run goes on with that. A run that doesn't end is stopped after limit.
async function runInChat(openChat, task, { onSession = () => {}, limit = 120 * minutes, startLimit = 2 * minutes, stopLimit = 10_000 } = {}) {
  const waiting = new Map();
  let session = null, declined, last, started = false, began = false, ended = false, over;
  const outcome = new Promise(resolve => { over = resolve; });
  const failed = error => ({ status: 'failed', error });
  const ready = new Promise(resolve => waiting.set('get_state', resolve));
  const chat = openChat(task.cwd, (record, queued) => {
    if (record.type === 'response') {
      const key = waiting.has(record.id) ? record.id : record.command;
      waiting.get(key)?.(record);
      waiting.delete(key);
    } else if (record.type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor'].includes(record.method)) {
      const asked = [record.title, record.message].filter(Boolean).join(': ') || 'a question';
      declined ??= asked;
      chat.send({ type: 'extension_ui_response', id: record.id, cancelled: true }).catch(() => {});
      return { type: 'extension_ui_request', method: 'notify', notifyType: 'warning', message: 'Declined, as this is a scheduled run: ' + asked };
    } else if (record.type === 'agent_start') started = true;
    else if (record.type === 'message_end' && record.message?.role === 'assistant') {
      last = record.message;
      if (!began && session) { began = true; onSession(session); } // Pi saves the chat from its first reply on
    } else if (record.type === 'agent_settled' && !queued) { // (queued: you wrote in its chat, and that goes next)
      over(last?.stopReason === 'aborted' || record.aborted ? { status: 'stopped' }
        : last?.stopReason === 'error' ? failed(last.errorMessage || 'Pi could not answer.') : { status: 'ok' });
    }
  }, ({ closed, message }) => { ended = true; over(closed ? { status: 'interrupted', error: 'Texture closed before it finished.' } : failed(message)); });
  const ask = async record => {
    const id = randomUUID(), answer = new Promise(resolve => waiting.set(id, resolve));
    await chat.send({ ...record, id });
    return answer;
  };
  (async () => {
    const state = await ready;
    if (!state.success) return over(failed(state.error));
    clearTimeout(slow);
    session = task.chat ?? state.data?.sessionFile ?? null;
    if (task.chat) { // a reminder: that chat goes on
      const opened = await ask({ type: 'switch_session', sessionPath: task.chat });
      if (!opened.success || opened.data?.cancelled) return over(failed(opened.error ?? 'Its chat could not be opened.'));
      await ask({ type: 'get_state' });
    }
    if (session) onSession(session);
    if (task.model && !task.chat) {
      const set = await ask({ type: 'set_model', provider: task.model.provider, modelId: task.model.id });
      if (!set.success) return over(failed((task.model.name || task.model.id) + ' is not available: ' + set.error)); // never another model instead
    }
    if (!task.chat) await ask({ type: 'set_session_name', name: task.name });
    const sent = await ask({ type: 'prompt', message: task.chat ? reminderText(task) : task.prompt });
    if (!sent.success) return over(failed(sent.error));
    // A command took the prompt: done, unless it gets Pi working.
    if (sent.data?.disposition === 'handled') setTimeout(() => { if (!started) over({ status: 'ok' }); }, 3000).unref?.();
  })().catch(error => over(failed(error.message)));
  const slow = setTimeout(() => over(failed('Pi did not start.')), startLimit);
  const long = setTimeout(() => over({ ...failed('Stopped after ' + Math.round(limit / minutes) + ' minutes.'), late: true }), limit);
  const { late, ...result } = await outcome;
  clearTimeout(slow); clearTimeout(long);
  if (late && !ended) {
    const settled = new Promise(resolve => { waiting.set('abort', resolve); });
    chat.send({ type: 'abort', id: randomUUID() }).catch(() => {});
    await Promise.race([settled, sleep(stopLimit)]);
  }
  if (!ended) { if (result.status === 'failed' && last?.stopReason !== 'error') chat.stop(); else chat.release(); }
  return { ...result, declined, session };
}

module.exports = { createScheduler, runInChat, reminderText };
