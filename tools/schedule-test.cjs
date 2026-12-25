// Tests scheduled tasks: npm run test:schedule. The times and the scheduler run on a fake clock with pretend runs;
// then the real backend does runs with a pretend Pi (below), which costs nothing. Everything is in a throwaway folder.
if (process.argv.includes('--mode')) return pretendPi();
const assert = require('node:assert/strict');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { nextRun, checkNext, cleanWhen, validZone } = require('../schedule-times.js');
const { createScheduler, runInChat } = require('../schedule.cjs');

const root = mkdtempSync(join(tmpdir(), 'texture-schedule-test-'));
const iso = t => t === null ? null : new Date(t).toISOString().slice(0, 16) + 'Z';
const at = text => Date.parse(text);
const hour = 3_600_000, day = 24 * hour;
const ny = 'America/New_York', wait = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what) { for (let i = 0; i < 400; i++) { if (await check()) return; await wait(25); } throw Error('Timed out: ' + what); }
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// Times
const next = (when, after, zone = 'UTC') => iso(nextRun(when, at(after), zone));
test('once', () => {
  const when = { type: 'once', at: at('2026-05-01T09:00Z') };
  assert.equal(next(when, '2026-05-01T08:59Z'), '2026-05-01T09:00Z');
  assert.equal(next(when, '2026-05-01T09:00Z'), null);
});
test('daily, in the task’s time zone', () => {
  const when = { type: 'daily', time: '09:00' };
  assert.equal(next(when, '2026-05-01T08:00Z'), '2026-05-01T09:00Z');
  assert.equal(next(when, '2026-05-01T09:00Z'), '2026-05-02T09:00Z');
  assert.equal(next(when, '2026-05-01T08:00Z', ny), '2026-05-01T13:00Z');
  assert.equal(next({ type: 'daily', time: '00:00' }, '2026-12-31T23:59Z'), '2027-01-01T00:00Z');
  assert.equal(next(when, '2026-05-01T01:00Z', 'Asia/Kolkata'), '2026-05-01T03:30Z');
});
test('chosen weekdays', () => { // 2026-05-01 is a Friday
  const when = { type: 'days', days: [1, 5], time: '09:00' };
  assert.equal(next(when, '2026-05-01T08:00Z'), '2026-05-01T09:00Z');
  assert.equal(next(when, '2026-05-01T09:00Z'), '2026-05-04T09:00Z');
  assert.equal(next({ type: 'days', days: [5], time: '09:00' }, '2026-05-01T09:00Z'), '2026-05-08T09:00Z');
  assert.equal(next({ type: 'days', days: [1], time: '08:00' }, '2026-05-03T23:30Z', 'Asia/Tokyo'), '2026-05-10T23:00Z'); // already Monday there
});
test('every few hours', () => {
  const when = { type: 'hours', every: 5, from: at('2026-05-01T10:30Z') };
  assert.equal(next(when, '2026-05-01T10:30Z'), '2026-05-01T15:30Z');
  assert.equal(next(when, '2026-05-02T00:00Z'), '2026-05-02T01:30Z');
  assert.equal(next(when, '2026-05-01T03:00Z'), '2026-05-01T05:30Z'); // the clock went back past its start
});
test('daylight saving', () => { // New York: forward 2026-03-08 at 02:00, back 2026-11-01 at 02:00
  const nine = { type: 'daily', time: '09:00' }, gap = { type: 'daily', time: '02:30' }, twice = { type: 'daily', time: '01:30' };
  assert.equal(next(nine, '2026-03-07T15:00Z', ny), '2026-03-08T13:00Z');
  assert.equal(next(nine, '2026-10-31T14:00Z', ny), '2026-11-01T14:00Z');
  assert.equal(next(gap, '2026-03-08T05:00Z', ny), '2026-03-08T07:30Z'); // no 02:30 that day: 03:30
  assert.equal(next(gap, '2026-03-08T07:30Z', ny), '2026-03-09T06:30Z');
  assert.equal(next(twice, '2026-11-01T04:30Z', ny), '2026-11-01T05:30Z'); // two 01:30s: the first one only
  assert.equal(next(twice, '2026-11-01T05:30Z', ny), '2026-11-02T06:30Z');
  assert.equal(next({ type: 'hours', every: 24, from: at('2026-03-07T14:00Z') }, '2026-03-08T00:00Z', ny), '2026-03-08T14:00Z');
});
test('a clock that was wrong', () => {
  const when = { type: 'daily', time: '09:00' }, now = at('2026-05-01T08:50Z');
  assert.equal(checkNext(at('2026-05-02T09:00Z'), when, now, 'UTC'), at('2026-05-02T09:00Z')); // back 10 minutes after today's run: not again
  assert.equal(checkNext(at('2031-05-02T09:00Z'), when, now, 'UTC'), at('2026-05-01T09:00Z')); // it said 2031
});
test('what a page sends is checked', () => {
  const now = at('2026-05-01T00:00Z');
  for (const bad of [null, {}, { type: 'daily', time: '24:00' }, { type: 'days', time: '09:00', days: [] }, { type: 'hours', every: 0 }, { type: 'hours', every: 1.5 }, { type: 'once', at: 'x' }]) assert.throws(() => cleanWhen(bad, now));
  assert.deepEqual(cleanWhen({ type: 'days', time: '09:00', days: [5, 1, 1, 9], x: 1 }, now), { type: 'days', days: [1, 5], time: '09:00' });
  assert.deepEqual(cleanWhen({ type: 'hours', every: 2, from: now + day }, now), { type: 'hours', every: 2, from: now });
  assert.ok(validZone('Europe/Berlin') && !validZone('Mars/Base') && !validZone(''));
});

// The scheduler, with pretend runs: each waits until the test ends it.
let folders = 0;
function world(start = '2026-05-01T08:00Z') {
  const file = join(root, 'w' + ++folders, 'schedule.json'), clock = { now: at(start), mono: 0 };
  const w = {
    file, clock,
    pass(ms) { clock.now += ms; clock.mono += ms; },
    process(owner) {
      const p = { runs: [], changes: 0 };
      p.schedule = createScheduler({ file, owner, now: () => clock.now, mono: () => clock.mono, onChange: () => { p.changes++; },
        run: task => new Promise(resolve => p.runs.push({ name: task.name, end: (status = 'ok', more) => resolve({ status, ...more }) })) });
      p.end = async (status, more) => { p.runs.at(-1).end(status, more); await p.schedule.settled(); };
      p.task = () => p.schedule.list()[0];
      return p;
    },
  };
  return w;
}
const daily = { prompt: 'Check the build', name: 'Build', cwd: '/x', when: { type: 'daily', time: '09:00' }, zone: 'UTC' };

test('runs once when due, then waits for the next time', async () => {
  const w = world(), p = w.process();
  await p.schedule.save(daily);
  assert.equal(iso(p.task().next), '2026-05-01T09:00Z');
  await p.schedule.tick(); assert.equal(p.runs.length, 0);
  w.pass(hour); await p.schedule.tick(); await p.schedule.tick();
  assert.equal(p.runs.length, 1); assert.ok(p.task().run);
  await p.end();
  assert.equal(p.task().last.status, 'ok'); assert.equal(p.task().run, null); assert.equal(iso(p.task().next), '2026-05-02T09:00Z');
  await p.schedule.tick(); assert.equal(p.runs.length, 1);
});
test('missed runs: one catch-up', async () => {
  const w = world(), p = w.process();
  await p.schedule.save({ ...daily, when: { type: 'hours', every: 1 } });
  w.pass(10 * day + 1); await p.schedule.tick(); await p.end(); await p.schedule.tick();
  assert.equal(p.runs.length, 1);
  assert.ok(p.task().next > w.clock.now && p.task().next <= w.clock.now + hour);
});
test('missed while closed: one catch-up in the next process, and none after a restart', async () => {
  const w = world(); await w.process().schedule.save(daily);
  w.pass(5 * day); const p = w.process(); await p.schedule.tick(); assert.equal(p.runs.length, 1); await p.end();
  const q = w.process(); await q.schedule.tick(); assert.equal(q.runs.length, 0);
});
test('once: runs late, then is over', async () => {
  const w = world(), p = w.process();
  const id = await p.schedule.save({ ...daily, when: { type: 'once', at: w.clock.now + hour } });
  w.pass(3 * day); await p.schedule.tick(); await p.end(); w.pass(day); await p.schedule.tick();
  assert.equal(p.runs.length, 1); assert.equal(p.task().enabled, false); assert.equal(p.task().next, null);
  await assert.rejects(p.schedule.switch(id, true), /passed/);
  await p.schedule.save({ ...p.task(), when: { type: 'once', at: w.clock.now + hour } }); // a new time puts it back on
  assert.equal(p.task().enabled, true);
  await assert.rejects(p.schedule.save({ ...daily, when: { type: 'once', at: w.clock.now - 1 } }), /passed/);
  assert.equal(p.schedule.list().length, 1);
});
test('no overlap: a run due while the last one goes on is skipped', async () => {
  const w = world(), p = w.process();
  const id = await p.schedule.save({ ...daily, when: { type: 'hours', every: 1 } });
  w.pass(hour); await p.schedule.tick(); w.pass(hour); await p.schedule.tick(); w.pass(hour); await p.schedule.tick();
  assert.equal(p.runs.length, 1);
  await assert.rejects(p.schedule.runNow(id), /already running/);
  await p.end(); await p.schedule.tick(); assert.equal(p.runs.length, 1);
  w.pass(hour); await p.schedule.tick(); assert.equal(p.runs.length, 2); await p.end();
});
test('two at a time, the rest wait their turn', async () => {
  const w = world(), p = w.process();
  for (const name of ['a', 'b', 'c']) await p.schedule.save({ ...daily, name });
  w.pass(day); await p.schedule.tick(); assert.equal(p.runs.length, 2);
  await p.schedule.tick(); assert.equal(p.runs.length, 2);
  for (const run of p.runs) run.end();
  await p.schedule.settled(); await p.schedule.tick(); assert.deepEqual(p.runs.map(r => r.name), ['a', 'b', 'c']); await p.end();
});
test('two processes, one data folder: one of them runs it', async () => {
  const w = world(), ps = [w.process('one:1:a'), w.process('two:1:b'), w.process('three:1:c')];
  await ps[0].schedule.save({ ...daily, when: { type: 'hours', every: 1 } });
  for (let i = 1; i <= 15; i++) {
    w.pass(hour); await Promise.all(ps.map(p => p.schedule.tick()));
    assert.equal(ps.reduce((n, p) => n + p.runs.length, 0), i);
    for (const p of ps) for (const run of p.runs) run.end();
    await Promise.all(ps.map(p => p.schedule.settled()));
  }
  const before = ps[1].changes; await ps[0].schedule.switch(ps[0].task().id, false); await ps[1].schedule.tick();
  assert.ok(ps[1].changes > before); // the other one's pages hear of it
});
test('closing: the run is marked cut short, and is not run again', async () => {
  const w = world(), p = w.process(); await p.schedule.save(daily);
  w.pass(hour); await p.schedule.tick(); p.schedule.stop();
  const q = w.process(); await q.schedule.tick();
  assert.equal(q.runs.length, 0); assert.equal(q.task().last.status, 'interrupted'); assert.equal(q.task().run, null); assert.equal(q.task().failures, 0);
  p.runs[0].end(); await wait(50); assert.equal(q.task().last.status, 'interrupted'); // too late to say otherwise
});
test('a crash on another machine: its run is given up after a silence, not before', async () => {
  const w = world(), p = w.process('elsewhere:1:a'), q = w.process();
  await p.schedule.save({ ...daily, when: { type: 'hours', every: 1 } });
  w.pass(hour); await p.schedule.tick();
  for (let i = 0; i < 10; i++) { w.pass(40_000); await p.schedule.tick(); await q.schedule.tick(); }
  assert.ok(q.task().run); // it is still being heard from
  w.clock.now += 30 * 60_000; await q.schedule.tick(); assert.ok(q.task().run); // the clock jumping is no silence
  w.pass(121_000); await q.schedule.tick(); assert.equal(q.task().run, null); assert.equal(q.task().last.status, 'interrupted');
  assert.equal(q.runs.length, 0);
});
test('a crash on this machine shows at once', async () => {
  const w = world(), p = w.process(require('node:os').hostname() + ':999999999:a'); await p.schedule.save(daily);
  w.pass(hour); await p.schedule.tick();
  const q = w.process(); await q.schedule.tick(); assert.equal(q.task().run, null); assert.equal(q.runs.length, 0);
});
test('the clock going back after a run does not run it again', async () => {
  const w = world('2026-05-01T08:59Z'), p = w.process(); await p.schedule.save(daily);
  w.pass(60_000); await p.schedule.tick(); await p.end();
  w.clock.now -= 2 * hour;
  for (let i = 0; i < 6; i++) { w.pass(hour); await p.schedule.tick(); }
  assert.equal(p.runs.length, 1);
});
test('paused after 3 failures in a row', async () => {
  const w = world(), p = w.process(); const id = await p.schedule.save(daily);
  const round = async status => { w.pass(day); await p.schedule.tick(); await p.end(status, { error: 'No credit' }); };
  await round('failed'); await round('failed'); await round('ok'); assert.equal(p.task().failures, 0);
  for (let i = 0; i < 3; i++) await round('failed');
  assert.equal(p.task().paused, true); assert.equal(p.task().enabled, false); assert.equal(p.task().last.error, 'No credit');
  const n = p.runs.length; w.pass(day); await p.schedule.tick(); assert.equal(p.runs.length, n);
  await p.schedule.switch(id, true); assert.equal(p.task().paused, false); assert.ok(p.task().next > w.clock.now);
});
test('switched off: nothing runs or is caught up; run now still works', async () => {
  const w = world(), p = w.process(), id = await p.schedule.save(daily);
  await p.schedule.switch(id, false); w.pass(3 * day); await p.schedule.tick(); assert.equal(p.runs.length, 0);
  await p.schedule.runNow(id); await until(() => p.runs.length, 'run now'); await p.end(); assert.equal(p.task().enabled, false);
  await p.schedule.switch(id, true); await p.schedule.tick(); assert.equal(p.runs.length, 1);
  await p.schedule.save({ ...p.task(), name: 'Other' }); assert.equal(p.schedule.list().length, 1); assert.equal(p.task().name, 'Other');
  await p.schedule.remove(id); assert.deepEqual(p.schedule.list(), []); await assert.rejects(p.schedule.runNow(id), /gone/);
});
test('deleted while running: the run ends quietly', async () => {
  const w = world(), p = w.process(), id = await p.schedule.save(daily);
  await p.schedule.runNow(id); await until(() => p.runs.length, 'run'); await p.schedule.remove(id); await p.end(); assert.deepEqual(p.schedule.list(), []);
});
test('unread runs, until opened', async () => {
  const w = world(), p = w.process(), id = await p.schedule.save(daily), session = join(root, 'a.jsonl');
  writeFileSync(session, '');
  await p.schedule.runNow(id); await until(() => p.runs.length, 'run'); await p.end('failed', { error: 'x', session });
  assert.equal(p.schedule.unread().get(session), 'failed'); assert.equal(p.task().fresh, true);
  await p.schedule.seen(); assert.equal(p.task().fresh, false); assert.equal(p.schedule.unread().size, 1);
  await p.schedule.seen(session); assert.equal(p.schedule.unread().size, 0);
});
test('a lock left behind, and a damaged file', async () => {
  const w = world(), p = w.process(); await p.schedule.save(daily);
  writeFileSync(w.file + '.lock', 'dead'); await p.schedule.switch(p.task().id, false); assert.equal(p.task().enabled, false);
  assert.ok(!existsSync(w.file + '.lock'));
  writeFileSync(w.file, '{"tas'); await assert.rejects(p.schedule.save(daily), /damaged/);
  assert.equal(readFileSync(w.file, 'utf8'), '{"tas'); // left for you to repair
});

// The backend, with the pretend Pi. Its prompt says what it does.
test('runs in real chats', async () => {
  const home = join(root, 'home'), cwd = join(root, 'project'), pi = join(root, 'pi');
  mkdirSync(join(home, 'agent'), { recursive: true }); mkdirSync(cwd);
  writeFileSync(pi, '#!/bin/sh\nexec "' + process.execPath + '" "' + __filename + '" "$@"\n'); chmodSync(pi, 0o755);
  Object.assign(process.env, { TEXTURE_PI: pi, PI_CODING_AGENT_DIR: join(home, 'agent'), PRETEND_LOG: join(root, 'log') });
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  const { createBackend } = require('../backend.cjs');
  for (const keepChats of [false, true]) {
    const backend = createBackend({ dataDir: join(home, 'data' + keepChats), keepChats }), events = [];
    const client = backend.connect(record => events.push(record)), h = client.handlers;
    client.setWorkspace(cwd);
    const zone = 'UTC', when = { type: 'daily', time: '09:00' };
    const go = async (prompt, more = {}) => {
      const id = await h.saveTask({ prompt, name: 'Task ' + prompt, cwd, when, zone, ...more });
      await h.runTask(id);
      await until(() => h.tasks().tasks.find(t => t.id === id).last, prompt);
      const task = h.tasks().tasks.find(t => t.id === id); await h.deleteTask(id); return task;
    };
    await assert.rejects(h.saveTask({ prompt: 'x', cwd: '/etc', when, zone }), /Open that folder/);
    let task = await go('fine');
    assert.equal(task.last.status, 'ok');
    const listed = (await h.sessions()).find(s => s.path === task.last.session);
    assert.equal(listed.name, 'Task fine'); assert.equal(listed.messages, 1);
    assert.equal((await h.running()).length, 0); // its Pi stopped, as nobody has the chat open
    task = await go('ask'); // a question is declined, and the run goes on
    assert.equal(task.last.status, 'ok'); assert.match(task.last.declined, /Delete everything/);
    assert.match(readFileSync(task.last.session, 'utf8'), /cancelled:true/);
    assert.ok(events.some(e => e.method === 'notify' && /Declined/.test(e.message)) && !events.some(e => e.method === 'confirm'));
    task = await go('error'); assert.equal(task.last.status, 'failed'); assert.equal(task.last.error, 'No credit');
    task = await go('crash'); assert.equal(task.last.status, 'failed'); assert.match(task.last.error, /Pi exited/);
    task = await go('fine', { model: { provider: 'p', id: 'good' } }); assert.equal(task.last.status, 'ok');
    task = await go('fine', { model: { provider: 'p', id: 'missing' } }); assert.equal(task.last.status, 'failed'); assert.match(task.last.error, /missing is not available/);
    task = await go('command'); assert.equal(task.last.status, 'ok');
    backend.setLock(folder => folder === cwd ? 'Laptop' : null);
    await assert.rejects(go('fine'), /Laptop/);
    backend.setLock(() => null);
    assert.equal((await h.taskModels()).models.length, 1);

    // While one runs: it can be joined and stopped, and changing folder or closing the chat doesn't end it.
    const id = await h.saveTask({ prompt: 'hang', cwd, when, zone }); await h.runTask(id);
    await until(() => h.tasks().tasks[0].run?.session, 'its session');
    await until(async () => (await h.sessions()).some(s => s.path === h.tasks().tasks[0].run?.session && s.working), 'the sidebar to say it works');
    client.setWorkspace(home); assert.equal((await h.running()).length, 0); client.setWorkspace(cwd);
    const [running] = await h.running(); assert.equal(running.unattended, true); assert.equal(running.busy, true);
    await h.closeChat(running.chatId); assert.equal((await h.running()).length, 1);
    assert.ok(h.attachChat(running.chatId)); await h.abort(running.chatId);
    await until(() => h.tasks().tasks[0].last, 'the stop'); assert.equal(h.tasks().tasks[0].last.status, 'stopped');
    const [open] = await h.running(); assert.equal(open.unattended, false); // you have it open, so it stays
    await h.closeChat(open.chatId);
    await h.deleteTask(id); backend.stopAll();
  }
  const args = readFileSync(join(root, 'log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(args.length > 10 && args.every(a => a.join(' ').startsWith('--mode rpc') && !a.some(x => /approve|^-a$|^-na$|tools/.test(x)))); // started as any chat
});
test('a run that never ends is stopped', async () => {
  const { spawn } = require('node:child_process');
  let stopped = false;
  const openChat = (cwd, onRecord, onEnd) => {
    const proc = spawn(process.env.TEXTURE_PI, ['--mode', 'rpc'], { cwd }); let buffer = '';
    proc.stdout.on('data', d => { const lines = (buffer + d).split('\n'); buffer = lines.pop(); for (const l of lines) onRecord(JSON.parse(l)); });
    const send = async r => { proc.stdin.write(JSON.stringify(r) + '\n'); };
    send({ type: 'get_state', id: 'x' });
    return { send, release: () => proc.kill(), stop: () => { stopped = true; proc.kill(); } };
  };
  const result = await runInChat(openChat, { cwd: join(root, 'project'), prompt: 'deaf', name: 'x' }, { limit: 1500, stopLimit: 200 });
  assert.equal(result.status, 'failed'); assert.match(result.error, /Stopped after/); assert.ok(stopped);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('ok  ' + name); } catch (error) { failed++; console.error('FAILED: ' + name + '\n', error); }
  }
  rmSync(root, { recursive: true, force: true });
  if (!failed) console.log('Schedule test passed');
  process.exit(failed ? 1 : 0);
})();

// Stands in for pi --mode rpc.
function pretendPi() {
  const fs = require('node:fs'), { join } = require('node:path'), { randomUUID } = require('node:crypto');
  const args = process.argv.slice(2);
  if (process.env.PRETEND_LOG) fs.appendFileSync(process.env.PRETEND_LOG, JSON.stringify(args) + '\n');
  const dir = join(process.env.PI_CODING_AGENT_DIR, 'sessions', '--' + process.cwd().replace(/^\//, '').replace(/\//g, '-') + '--');
  const file = join(dir, Date.now() + '_' + randomUUID() + '.jsonl'), timestamp = new Date().toISOString();
  const lines = [{ type: 'session', version: 3, id: 'x', timestamp, cwd: process.cwd() }];
  const out = record => process.stdout.write(JSON.stringify(record) + '\n');
  const save = () => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n'); };
  const reply = (text, more = {}) => {
    const message = { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', ...more };
    lines.push({ type: 'message', id: randomUUID(), timestamp, message }); save(); out({ type: 'message_end', message });
  };
  const settle = () => { out({ type: 'agent_end' }); out({ type: 'agent_settled' }); };
  const handle = r => {
    const ok = data => out({ type: 'response', id: r.id, command: r.type, success: true, data }), no = error => out({ type: 'response', id: r.id, command: r.type, success: false, error });
    if (r.type === 'get_state') return ok({ sessionFile: args.includes('--no-session') ? undefined : file, model: { provider: 'p', id: 'good', name: 'Good' } });
    if (r.type === 'get_available_models') return ok({ models: [{ provider: 'p', id: 'good', name: 'Good' }] });
    if (r.type === 'set_model') return r.modelId === 'good' ? ok({}) : no('Model not found');
    if (r.type === 'set_session_name') { lines.push({ type: 'session_info', id: 'n', timestamp, name: r.name }); return ok(); }
    if (r.type === 'abort') { ok(); if (lines.some(l => l.message?.content === 'deaf')) return; reply('', { stopReason: 'aborted' }); return settle(); }
    if (r.type === 'extension_ui_response') { reply('cancelled:' + r.cancelled); return settle(); }
    if (r.type !== 'prompt') return no('?');
    if (r.message === 'command') return ok({ disposition: 'handled' });
    lines.push({ type: 'message', id: 'u', timestamp, message: { role: 'user', content: r.message } });
    ok({ disposition: 'started' }); out({ type: 'agent_start' });
    if (r.message === 'fine') { reply('Done'); settle(); }
    if (r.message === 'error') { reply('', { stopReason: 'error', errorMessage: 'No credit' }); settle(); }
    if (r.message === 'ask') out({ type: 'extension_ui_request', id: 'q', method: 'confirm', title: 'Delete everything?' });
    if (r.message === 'crash') process.exit(3);
    if (r.message === 'hang') reply('Working', { stopReason: 'toolUse' });
  };
  let buffer = '';
  process.stdin.on('data', d => { const all = (buffer + d).split('\n'); buffer = all.pop(); all.forEach(l => handle(JSON.parse(l))); });
  process.stdin.on('end', () => process.exit(0));
}
