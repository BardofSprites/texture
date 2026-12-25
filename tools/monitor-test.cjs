// Tests Pi's monitor tool (pi/monitor.mjs) with a real Pi and a stand-in model, in throwaway folders. Uses the pi on PATH,
// or TEXTURE_PI. Run with: npm run test:monitor
const { mkdtempSync, mkdirSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { fakeModel } = require('./fake-model.cjs');

const root = mkdtempSync(join(tmpdir(), 'texture-monitor-test-'));
const agentDir = process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
const work = join(root, 'work'), dataDir = join(root, 'data');
mkdirSync(work);
const wait = ms => new Promise(r => setTimeout(r, ms));
const fail = message => { throw Error(message); };
async function until(check, message, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const found = await check(); if (found) return found; await wait(20); }
  fail(typeof message === 'function' ? message() : message);
}
// The processes of this test's commands: each has the folder in its command line.
const alive = mark => execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' }).split('\n').filter(l => l.includes(root + '/' + mark));
const gone = (mark, ms = 5000) => until(() => !alive(mark).length, () => 'Still running: ' + alive(mark).join('\n'), ms);

// Each part has a Pi, a model and folders of its own, in a process of its own, so they run side by side.
async function part(which) {
  const model = await fakeModel(agentDir), { requests } = model;
  const { createBackend } = require('../backend.cjs');
  const backend = createBackend({ dataDir, keepChats: true });
  const events = [], client = backend.connect(e => events.push(e)), a = client.handlers;
  client.setWorkspace(work);
  let id = randomUUID(), n = 0;
  const open = async () => { id = randomUUID(); await a.openChat(id); await until(() => events.some(e => e.chatId === id && e.command === 'get_state'), 'Pi did not start'); };
  const next = async what => { const i = n++; return until(() => requests[i], () => 'No request ' + i + ': ' + what + JSON.stringify(events.filter(e => /error|monitors/.test(e.type)).slice(-4))); };
  const last = ask => ask.users.at(-1);
  const watch = () => events.findLast(e => e.type === 'texture_monitors' && e.chatId === id);
  const seen = () => events.filter(e => e.type === 'message_start' && e.chatId === id && e.message.customType === 'texture-monitor').flatMap(e => e.message.details.events);
  const idle = () => until(async () => !(await a.running()).find(c => c.chatId === id)?.busy, 'Still busy');
  const start = async (args, say = 'watch it') => {
    await a.prompt(id, say);
    (await next('the prompt')).tool('', 'monitor', { action: 'start', ...args });
    return next('after the tool');
  };
  const has = (text, ...parts) => { for (const part of parts) if (!text.includes(part)) fail('Expected “' + part + '” in: ' + text); };

  if (which === 'events') {
  // An idle Pi is woken by what is printed, lines close together as one event, and by the end.
  await open();
  let ask = await start({ command: 'sleep 1; echo one; echo two >&2; sleep 4; printf "\\033[31mthree\\033[0m"; exit 3 # ' + root + '/a', name: 'Count' });
  if (watch()?.monitors[0]?.name !== 'Count') fail('It is not shown');
  ask.text('Started'); await idle();
  ask = await next('the first event');
  has(last(ask), 'not from the user', 'name="Count"', 'one\n', 'two\n');
  if (last(ask).includes('three')) fail('Not split');
  ask.text('Seen');
  ask = await next('the end');
  has(last(ask), '\nthree\n', 'exit code 3');
  await until(() => !watch().monitors.length, 'It is still shown');
  // What you send meanwhile waits its turn, and is not lost.
  await a.prompt(id, 'mine');
  ask.text('Over');
  ask = await next('your message'); has(last(ask), 'mine'); ask.text('ok'); await idle();
  if (seen().length !== 2 || seen()[1].end.code !== 3) fail('Events: ' + JSON.stringify(seen()));

  // While Pi works, events go in between its steps.
  ask = await start({ command: 'sleep .3; echo early; sleep 100; : # ' + root + '/b', name: 'Mid' });
  ask.tool('sleep 1');
  ask = await next('the step after');
  has(last(ask), 'early'); ask.text('done'); await idle();
  // Your Stop button: the whole group goes, and Pi is not woken for it, but told with your next message.
  if (!alive('b').length) fail('It is not running');
  await a.stopMonitor(id, watch().monitors[0].id);
  await gone('b'); await until(() => !watch().monitors.length, 'Stopped but shown');
  await wait(1500);
  if (requests.length !== n) fail('Woken by your own stop');
  await a.prompt(id, 'so?'); ask = await next('after stop');
  has(ask.users.slice(-2).join('\n'), 'so?', 'stopped by the user'); ask.text('ok'); await idle();

  // Stop during a reply: events wait for you.
  ask = await start({ command: 'sleep 2; echo later; sleep 100; : # ' + root + '/c', name: 'Later' });
  await a.abort(id); await idle();
  await wait(3500);
  if (requests.length !== n) fail('Woken after Stop');
  if (watch().pending || !watch().monitors.length) fail('Pending after Stop');
  await a.prompt(id, 'go on'); ask = await next('after Stop');
  has(ask.users.slice(-2).join('\n'), 'later');
  // Pi's own list and stop.
  ask.tool('', 'monitor', { action: 'list' }); ask = await next('list');
  ask.tool('', 'monitor', { action: 'stop', id: watch().monitors[0].id }); ask = await next('stop');
  await gone('c'); ask.text('ok'); await idle();

  } else if (which === 'limits') {
  await open();
  let ask;
  // The time limit, with a program that will not listen; and what a command leaves behind.
  ask = await start({ command: 'trap "" TERM; while :; do sleep 1; done # ' + root + '/d', name: 'Deaf', minutes: 0.02 });
  ask.text('ok'); ask = await next('the limit'); has(last(ask), 'time limit'); ask.text('ok'); await gone('d'); await idle();
  ask = await start({ command: 'sleep 1; (sleep 100; : ' + root + '/e) & echo left', name: 'Leaves' });
  ask.text('ok'); ask = await next('its end'); has(last(ask), 'left', 'exit code 0'); ask.text('ok'); await gone('e'); await idle();
  // One that floods, and long lines.
  ask = await start({ command: 'sleep 1; head -c 3000 /dev/zero | tr "\\0" x; echo; yes ' + root + '/f', name: 'Flood' });
  ask.text('ok'); ask = await next('the flood');
  has(last(ask), 'printed too much', 'earlier lines left out');
  if (last(ask).length > 12000) fail('Too long: ' + last(ask).length);
  ask.text('ok'); await gone('f'); await idle();

  } else {
  await open();
  let ask;
  // The chat as it is read from its file has the events, and the end of what ran when it closed.
  ask = await start({ command: 'sleep 1; echo hi', name: 'First' }); ask.text('ok'); ask = await next('its end'); ask.text('ok'); await idle();
  ask = await start({ command: 'sleep 100; : # ' + root + '/g', name: 'Closing' });
  ask.text('ok'); await idle();
  if (!backend.busyIn(work)) fail('The project could be moved away while watching');
  const { sessionFile } = (await a.running())[0];
  await a.closeChat(id); await gone('g');
  await until(() => readFileSync(sessionFile, 'utf8').includes('"how":"closed"'), 'Its end is not in the chat');
  await a.sessions();
  const custom = (await a.readTranscript(sessionFile)).filter(m => m.role === 'custom').flatMap(m => m.details.events);
  if (custom[0]?.name !== 'First' || custom.at(-1)?.end?.how !== 'closed') fail('Transcript: ' + JSON.stringify(custom));

  // Pi killed: what it watched goes too. Then the client leaves, which must not end a chat that watches.
  await open();
  ask = await start({ command: 'sleep 100; : # ' + root + '/h', name: 'Orphan' }); ask.text('ok'); await idle();
  const pi = execFileSync('ps', ['-eo', 'pid,ppid'], { encoding: 'utf8' }).split('\n').map(l => l.trim().split(/\s+/).map(Number));
  const shell = Number(alive('h')[0].trim().split(/\s+/)[0]);
  process.kill(pi.find(([pid]) => pid === shell)[1], 'SIGKILL');
  await gone('h');
  await open();
  ask = await start({ command: 'sleep 3; echo away # ' + root + '/i', name: 'Away' }); ask.text('ok'); await idle();
  client.disconnect();
  ask = await next('an event with nobody there'); has(last(ask), 'away'); ask.text('ok');
  }
  backend.stopAll();
  await gone('');
  model.close();
}
async function main() {
  const parts = ['events', 'limits', 'closing'], { spawn } = require('node:child_process');
  const codes = await Promise.all(parts.map(name => new Promise(resolve => spawn(process.execPath, [__filename, name], { stdio: 'inherit' }).on('close', resolve))));
  const failed = parts.filter((_, i) => codes[i]);
  if (failed.length) fail('Failed: ' + failed.join(', '));
  console.log('Texture monitor test passed');
}
(process.argv[2] ? part(process.argv[2]) : main()).then(() => 0, error => { console.error(error); return 1; }).then(async code => { await wait(500); rmSync(root, { recursive: true, force: true }); process.exit(code); });
