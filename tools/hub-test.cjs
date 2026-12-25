// npm run test:hub. Starts a hub server (as the phone runs it, TEXTURE_HUB=1) and a plain server, each with its own scratch home, then drives the hub
// like the phone page would: add the plain server as a device, move a project there, edit both sides, move it back
// (a conflict, answered through texture_decide), and check files and owners at each step.
const { spawn } = require('node:child_process');
const { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, unlinkSync } = require('node:fs');
const { join } = require('node:path');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');

const repo = join(__dirname, '..');
const base = mkdtempSync(join(tmpdir(), 'texture-hub-test-'));
const KEY_A = 'hubkey-aaaaaaaaaaaaaaaaaaaaaaaaaa', KEY_B = 'plainkey-bbbbbbbbbbbbbbbbbbbbbbbbb';
const procs = [];
function server(name, port, key, extra) {
  const home = join(base, name);
  mkdirSync(join(home, 'projects'), { recursive: true });
  const p = spawn(process.execPath, [join(repo, 'server.cjs')], {
    env: { PATH: process.env.PATH, HOME: home, PORT: String(port), TEXTURE_HOST: '127.0.0.1', TEXTURE_ACCESS_KEY: key, TEXTURE_SMOKE: '1',
      PI_CODING_AGENT_DIR: join(home, '.pi/agent'), ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', d => process.env.VERBOSE && process.stdout.write(name + ': ' + d));
  p.stderr.on('data', d => process.stdout.write(name + ' ERR: ' + d));
  procs.push(p);
  return home;
}
const wait = ms => new Promise(r => setTimeout(r, ms));
async function up(port) { for (let i = 0; i < 50; i++) { try { if ((await fetch('http://127.0.0.1:' + port + '/health')).ok) return; } catch {} await wait(100); } throw Error('server ' + port + ' did not start'); }

async function until(done, what) { for (let i = 0; i < 300; i++) { if (done()) return; await wait(50); } throw Error('FAILED: ' + what); }
// The phone's way to the home server, which can go dead: open connections stay open, but nothing gets through.
function deadableLink(port) {
  const links = new Set();
  const listener = net.createServer(from => {
    const link = { dead: false }, to = net.connect(port, '127.0.0.1');
    links.add(link);
    for (const [a, b] of [[from, to], [to, from]]) {
      a.on('data', d => link.dead || b.write(d));
      a.on('error', () => {});
      a.on('close', () => { links.delete(link); if (!link.dead) b.destroy(); });
    }
  });
  listener.unref();
  return new Promise(resolve => listener.listen(0, '127.0.0.1', () => resolve({ url: 'http://127.0.0.1:' + listener.address().port, dead: () => { for (const l of links) l.dead = true; } })));
}

function page(port, key, workspace, { clientId, since } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
    let id = 1; const pending = new Map(); const events = [];
    const api = {
      events,
      call: (method, ...args) => new Promise((res, rej) => { const n = id++; pending.set(n, { res, rej }); ws.send(JSON.stringify({ id: n, method, args })); }),
      onDecide: null,
      close: () => ws.close(),
      seq: () => Math.max(...events.map(e => e.seq ?? 0)),
    };
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', key, workspace, clientId, since })));
    ws.on('message', data => {
      const m = JSON.parse(data);
      if (m.type === 'welcome') { events.push(...m.events); return resolve(Object.assign(api, { clientId: m.clientId, resumed: m.resumed })); }
      if (m.type === 'denied') return reject(Error('denied'));
      if (m.type === 'event') { events.push(m.record); if (m.record.type === 'texture_decide') api.onDecide?.(m.record); return; }
      if (m.type === 'result') { const c = pending.get(m.id); pending.delete(m.id); m.error != null ? c.rej(Error(m.error)) : c.res(m.result); }
    });
    ws.on('error', reject);
  });
}
const check = (ok, what) => { if (!ok) throw Error('FAILED: ' + what); console.log('ok  ' + what); };

(async () => {
  const a = server('phone', 18801, KEY_A, { TEXTURE_HUB: '1' });
  const b = server('home', 18802, KEY_B, {});
  await Promise.all([up(18801), up(18802)]);
  const link = await deadableLink(18802);
  // A project the home server had before the phone knew it.
  const own = join(b, 'projects', 'own-app'), ownChats = join(b, '.pi/agent/sessions', '--' + own.slice(1).replace(/\//g, '-') + '--');
  mkdirSync(own, { recursive: true }); mkdirSync(ownChats, { recursive: true });
  writeFileSync(join(own, 'app.txt'), 'made on the home server\n');
  const at = new Date().toISOString();
  writeFileSync(join(ownChats, 'own.jsonl'), [
    { type: 'session', version: 3, id: 'own', timestamp: at, cwd: own },
    { type: 'message', id: 'm1', parentId: null, timestamp: at, message: { role: 'user', content: 'Chat from the server', timestamp: Date.now() } },
  ].map(JSON.stringify).join('\n') + '\n');
  const demo = join(a, 'projects', 'demo');
  mkdirSync(demo, { recursive: true });
  writeFileSync(join(demo, 'notes.txt'), 'from the phone\n');
  let p = await page(18801, KEY_A, demo);
  await wait(300);

  const list0 = await p.call('devices');
  check(list0.length === 1 && list0[0].id === 'local' && list0[0].name === 'Local', 'the hub lists itself as Local');
  const added = await p.call('putDevice', null, { name: 'Home server', url: link.url, key: KEY_B });
  check(added.kind === 'server', 'adds the plain server as a device');
  await wait(800);
  const list1 = await p.call('devices');
  check(list1.find(d => d.id === added.id)?.status === 'online', 'the plain server is online');
  check(p.events.some(e => e.type === 'texture_devices'), 'the page heard the device list change');
  // Scheduled tasks on that server, through the hub: its projects, adding one, running it, and the server's word that it changed.
  const onServer = (method, ...args) => p.call('deviceCall', added.id, method, args);
  check((await onServer('taskFolders')).some(f => f.cwd === own), 'the server offers its projects for a task');
  const taskId = await onServer('saveTask', { prompt: 'Tidy up', cwd: own, when: { type: 'daily', time: '09:00' }, zone: 'Europe/Berlin' });
  await onServer('runTask', taskId);
  await wait(500);
  const { alwaysOn, tasks } = await onServer('tasks');
  check(alwaysOn && tasks.length === 1 && tasks[0].last?.status === 'ok' && tasks[0].next > Date.now(), 'a task on the server is added and run');
  check(p.events.some(e => e.type === 'texture_schedule' && e.device === added.id), 'the page heard of the run');
  check((await p.call('tasks')).tasks.length === 0 && !(await p.call('tasks')).alwaysOn, 'the task is the server’s alone, and the hub runs tasks only while open');
  await onServer('switchTask', taskId, false); await onServer('tasksSeen', tasks[0].last.session); await onServer('deleteTask', taskId);
  check((await onServer('tasks')).tasks.length === 0, 'a task on the server is deleted');
  rmSync(tasks[0].last.session);
  check((await onServer('chatSettings')).compaction === true && await onServer('replyLimit') === 64000, 'the server\'s chat settings can be read');
  check((await p.call('projectOwner')).owner === 'local', 'the phone has the project at first');

  // Its own projects are listed at once, nothing is made here until one is opened.
  const listed = await p.call('deviceSessions');
  const offer = listed.lists.find(l => l.offered);
  const ownHere = join(a, 'projects', 'own-app');
  check(offer?.cwd === ownHere && offer.sessions[0].title === 'Chat from the server' && listed.owners[ownHere] === added.id, 'a server\'s own chats are listed when it is added');
  check(!existsSync(ownHere), 'no folder is made for them yet');
  await p.call('openLinkedFolder', ownHere);
  check((await p.call('projectOwner')).owner === added.id, 'opening one links it, still on the home server');
  const linkedList = await p.call('deviceSessions');
  check(!linkedList.lists.some(l => l.offered) && linkedList.lists.some(l => !l.cwd && l.sessions.length === 1), 'it is then listed once, as this folder\'s');
  const transcript = await p.call('deviceCall', added.id, 'readTranscript', [offer.sessions[0].path]);
  check(JSON.stringify(transcript).includes('Chat from the server'), 'its chat can be read');
  await p.call('moveChat', { to: 'local' });
  check(readFileSync(join(ownHere, 'app.txt'), 'utf8') === 'made on the home server\n' && (await p.call('sessions')).some(s => s.here && s.title === 'Chat from the server'), 'it moves here with its files and chats');
  await p.call('setFolder', demo);

  const moved = await p.call('moveChat', { to: added.id });
  check(moved && moved.session == null, 'moves the project to the home server');
  const remote = join(b, 'projects', 'demo');
  check(existsSync(join(remote, 'notes.txt')) && readFileSync(join(remote, 'notes.txt'), 'utf8') === 'from the phone\n', 'the file arrived on the home server');
  check((await p.call('projectOwner')).owner === added.id, 'the home server has the project now');
  check(p.events.some(e => e.type === 'texture_handoff' && e.text), 'the page heard the move\'s progress');
  const sessions = await p.call('deviceSessions');
  check(Array.isArray(sessions.lists) && sessions.owner === added.id, 'deviceSessions answers for the folder');
  const running = await p.call('deviceCall', added.id, 'running', []);
  check(Array.isArray(running), 'deviceCall reaches the home server');
  const queue = await p.call('deviceCall', added.id, 'queue', [crypto.randomUUID(), 'take', '']).catch(err => err.message);
  check(/not connected/.test(queue), 'the message queue of a chat there can be reached');

  // The page is away while a chat on the home server goes on: it catches up on that too, and is not started over.
  const chat = randomUUID(), asked1 = randomUUID();
  await p.call('deviceCall', added.id, 'openChat', [chat]);
  await until(() => p.events.some(e => e.chatId === chat && e.command === 'get_state'), 'Pi did not start on the home server');
  const other = await page(18801, KEY_A, demo);
  p.close();
  await other.call('deviceCall', added.id, 'rpc', [chat, asked1, 'get_session_stats', null]);
  await until(() => other.events.some(e => e.id === asked1), 'no answer from the home server');
  other.close();
  p = await page(18801, KEY_A, demo, { clientId: p.clientId, since: p.seq() });
  check(p.resumed && p.events.some(e => e.id === asked1 && e.device === added.id), 'a page that was away catches up on a chat on another device');

  // The phone's connection to the home server dies without closing (it changed networks): waking finds out and makes
  // a new one, and a call made meanwhile waits for that.
  link.dead();
  const from = Date.now();
  await p.call('wake');
  await p.call('deviceCall', added.id, 'running', []);
  check(Date.now() - from < 6000, 'a dead connection to the home server is replaced (' + (Date.now() - from) + ' ms)');
  await p.call('deviceCall', added.id, 'closeChat', [chat]);

  // A file a chat made there: known, previewed and downloaded through the phone; nothing outside the project is.
  writeFileSync(join(remote, 'data.csv'), 'a,b\n1,2\n');
  writeFileSync(join(b, 'private.csv'), 'secret\n');
  symlinkSync(join(b, 'private.csv'), join(remote, 'link.csv'));
  const info = await p.call('deviceCall', added.id, 'fileInfo', [['data.csv', join(remote, 'data.csv'), 'notes.txt']]);
  check(info.files['data.csv']?.kind === 'csv' && info.files[join(remote, 'data.csv')]?.size === 8 && !info.files['notes.txt'], 'the phone knows of a file on the home server');
  const page1 = randomUUID() + '.html';
  await p.call('deviceFilePreview', added.id, 'data.csv', '<body><script data-texture-file></script></body>', page1);
  const shown = await fetch('http://127.0.0.1:18801/artifact/' + page1);
  check((await shown.text()).includes(Buffer.from('a,b\n1,2\n').toString('base64')) && /sandbox/.test(shown.headers.get('content-security-policy')), 'it is previewed on the phone, sandboxed');
  const ticket = await p.call('deviceFileTicket', added.id, 'data.csv');
  check(await (await fetch('http://127.0.0.1:18801/download/' + ticket)).text() === 'a,b\n1,2\n', 'and downloaded there');
  for (const target of ['link.csv', '../../private.csv', join(b, 'private.csv')]) {
    check(/outside/.test(await p.call('deviceCall', added.id, 'fileData', [target]).catch(e => e.message)), 'but not ' + target.replace(b, ''));
  }
  unlinkSync(join(remote, 'link.csv'));

  // Both sides change the file: moving back is a conflict, which the page settles.
  writeFileSync(join(remote, 'notes.txt'), 'edited on the home server\n');
  writeFileSync(join(demo, 'notes.txt'), 'edited on the phone meanwhile\n');
  let asked;
  p.onDecide = record => { asked = record; p.call('decided', record.id, 'from'); };
  const back = await p.call('moveChat', { to: 'local' });
  check(asked && asked.conflicts.includes('notes.txt'), 'the conflict was asked of the page');
  check(back && readFileSync(join(demo, 'notes.txt'), 'utf8') === 'edited on the home server\n', 'the moving side\'s version won, as chosen');
  check((await p.call('projectOwner')).owner === 'local', 'the phone has the project again');

  // Cancelling a conflict leaves everything where it was.
  writeFileSync(join(demo, 'notes.txt'), 'phone v3\n');
  await p.call('moveChat', { to: added.id });
  writeFileSync(join(remote, 'notes.txt'), 'home v4\n');
  writeFileSync(join(demo, 'notes.txt'), 'phone v4\n');
  p.onDecide = record => p.call('decided', record.id, null);
  const cancelled = await p.call('moveChat', { to: 'local' });
  check(cancelled === null && (await p.call('projectOwner')).owner === added.id, 'a cancelled conflict leaves the project on the home server');

  await p.call('removeDevice', added.id);
  check((await p.call('devices')).length === 1, 'removes the device');
  check(!JSON.parse(readFileSync(join(a, '.texture-server', 'devices.json'), 'utf8')).servers.length, 'devices.json is in the hub server\'s folder');
  p.close();
  console.log('Hub test passed');
})().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => { for (const p of procs) p.kill(); setTimeout(() => rmSync(base, { recursive: true, force: true }), 500); });
