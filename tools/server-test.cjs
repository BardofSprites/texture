// Tests the Texture server: start it on a free port with a throwaway folder, then act as clients over the WebSocket.
// Needs pi on PATH (it starts without sessions or extensions, and sends no prompts). Run with: npm run test:server
const { spawn } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');

const root = mkdtempSync(join(tmpdir(), 'texture-server-test-'));
const projects = join(root, 'projects');
require('node:fs').mkdirSync(join(projects, 'app'), { recursive: true });
writeFileSync(join(projects, 'app', 'notes.txt'), 'hello from the server\n');
const key = randomUUID() + randomUUID();
const port = 20000 + Math.floor(Math.random() * 20000);
const server = spawn(process.execPath, [join(__dirname, '..', 'server.cjs')], {
  env: { ...process.env, PORT: String(port), TEXTURE_ACCESS_KEY: key, TEXTURE_DATA: join(root, 'data'), TEXTURE_PROJECTS: projects, TEXTURE_SMOKE: '1' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const base = 'http://127.0.0.1:' + port;
const fail = message => { throw Error(message); };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(check, message, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await wait(50); }
  fail(message);
}

// A client: hello, calls, and the events it receives.
function client({ clientId = randomUUID(), since, workspace, key: k = key } = {}) {
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  const c = { ws, events: [], results: new Map(), nextId: 1, welcome: null, closed: null, clientId };
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', key: k, clientId, since, workspace })));
  ws.on('message', data => {
    const m = JSON.parse(data);
    if (m.type === 'welcome') { c.welcome = m; c.events.push(...m.events); }
    else if (m.type === 'event') c.events.push(m.record);
    else if (m.type === 'result') c.results.get(m.id)?.(m);
    else if (m.type === 'denied') c.denied = true;
  });
  ws.on('close', code => { c.closed = code; });
  c.call = (method, ...args) => new Promise((resolve, reject) => {
    const id = c.nextId++;
    c.results.set(id, m => m.error != null ? reject(Error(m.error)) : resolve(m.result));
    ws.send(JSON.stringify({ id, method, args }));
  });
  c.ready = () => until(() => c.welcome, 'No welcome');
  c.seq = () => Math.max(c.welcome?.seq ?? 0, ...c.events.map(e => e.seq ?? 0));
  return c;
}

async function main() {
  await until(async () => (await fetch(base + '/health').catch(() => null))?.ok, 'Server did not start');
  // The page and its files, with the client script and a policy that keeps it to this server.
  const page = await (await fetch(base + '/')).text();
  if (!page.includes('src="web.js"') || !page.includes("connect-src 'self'")) fail('Page is missing web.js or its policy');
  if (!(await fetch(base + '/web.js')).ok || !(await fetch(base + '/welcome.js')).ok || !(await fetch(base + '/node_modules/marked/lib/marked.umd.js')).ok) fail('Assets missing');
  if ((await fetch(base + '/server.cjs')).status !== 404 || (await fetch(base + '/../package.json')).status !== 404) fail('Serves files it should not');

  // A wrong key is refused.
  const intruder = client({ key: 'wrong-key-wrong-key-wrong-key' });
  await until(() => intruder.closed, 'Wrong key was not refused');
  if (intruder.closed !== 4003 || intruder.welcome) fail('Wrong key got in');

  // A client starts in the projects folder and opens a chat.
  const phone = client();
  await phone.ready();
  await until(() => phone.events.some(e => e.type === 'texture_workspace' && e.cwd === projects), 'Did not start in projects');
  await phone.call('setFolder', join(projects, 'app'));
  await until(() => phone.events.some(e => e.type === 'texture_workspace' && e.cwd === join(projects, 'app')), 'Folder did not change');
  const chatId = randomUUID();
  await phone.call('openChat', chatId);
  await until(() => phone.events.some(e => e.chatId === chatId && e.type === 'response' && e.command === 'get_state'), 'Pi did not start');
  const running = await phone.call('running');
  if (running.length !== 1 || running[0].chatId !== chatId || running[0].busy) fail('running() is wrong: ' + JSON.stringify(running));

  // The phone sleeps: its connection drops. Meanwhile the chat produces events (here a laptop asks it something).
  const before = phone.seq();
  phone.ws.terminate();
  await until(() => phone.closed, 'Did not close');
  const laptop = client({ workspace: join(projects, 'app') });
  await laptop.ready();
  const id = randomUUID();
  await laptop.call('rpc', chatId, id, 'get_session_stats', null);
  await until(() => laptop.events.some(e => e.id === id), 'Laptop got no answer: ' + JSON.stringify(laptop.events).slice(0, 600));
  // The phone wakes: it catches up on exactly what it missed, and still has its chat.
  const woke = client({ clientId: phone.welcome.clientId, since: before });
  await woke.ready();
  if (!woke.welcome.resumed || !woke.events.some(e => e.id === id)) fail('Phone did not catch up: ' + JSON.stringify(woke.welcome).slice(0, 300));
  if (woke.events.some(e => e.seq <= before)) fail('Phone got events twice');
  if ((await woke.call('running')).length !== 1) fail('Chat did not survive the phone sleeping');

  // A page that reloaded (new client) joins the running chat instead of starting another Pi.
  const reloaded = client({ workspace: join(projects, 'app') });
  await reloaded.ready();
  const joined = await reloaded.call('attachChat', chatId);
  if (!joined || joined.busy) fail('Could not join the running chat');
  if (await reloaded.call('attachChat', randomUUID())) fail('Joined a chat that does not exist');

  // Files: the folder picker, a file link shown from the server, an upload for the + button, and a preview page.
  const listing = await woke.call('listDirs', projects);
  if (listing.dirs.join() !== 'app') fail('listDirs is wrong: ' + JSON.stringify(listing));
  const made = await woke.call('makeDir', projects, 'new project');
  if (made !== join(projects, 'new project')) fail('makeDir is wrong');
  await woke.call('makeDir', projects, '../escape').then(() => fail('makeDir made a folder outside'), () => {});
  const file = await woke.call('readFile', 'notes.txt');
  if (file.text !== 'hello from the server\n') fail('readFile is wrong: ' + JSON.stringify(file));
  const upload = await woke.call('upload', 'report.txt', Buffer.from('uploaded').toString('base64'));
  if (upload.kind !== 'path' || !upload.path.endsWith('/report.txt')) fail('upload is wrong: ' + JSON.stringify(upload));
  const name = randomUUID() + '.html';
  await woke.call('artifact', '<p>preview</p>', name);
  const preview = await fetch(base + '/artifact/' + name);
  if (!preview.ok || !/sandbox allow-scripts/.test(preview.headers.get('content-security-policy')) || !/connect-src 'none'/.test(preview.headers.get('content-security-policy'))) fail('Preview is not sandboxed');
  if ((await fetch(base + '/artifact/' + randomUUID() + '.html')).status !== 404) fail('Unknown preview served');

  // Usage another device sent: kept, added to this server's own, and never double-counted.
  const laptopUsage = { sessions: [{ path: '/laptop/s/a.jsonl', cwd: '/laptop/app', label: 'Laptop chat', started: 1 }], models: ['p/m'],
    replies: [[Date.now(), 0.25, 10, 5, 0, 0, 0, 0, 'r1|t'], [Date.now(), 0.5, 10, 5, 0, 0, 0, 0, 'r2|t'], [Date.now(), 0.5, 10, 5, 0, 0, 0, 0, 'r2|t']] };
  await woke.call('putUsage', { id: 'laptop-1', name: 'Laptop' }, laptopUsage);
  await woke.call('putUsage', { id: '../x', name: 'Bad' }, laptopUsage).then(() => fail('putUsage took a bad device id'), () => {});
  await woke.call('putUsage', { id: 'laptop-2', name: 'Bad' }, { sessions: [], models: [], replies: [[1, 2]] }).then(() => fail('putUsage took bad usage'), () => {});
  const merged = await woke.call('usage');
  const laptopIndex = merged.devices.findIndex(d => d.name === 'Laptop');
  if (!merged.devices.some(d => d.here) || laptopIndex < 0 || !merged.devices[laptopIndex].at) fail('Usage does not list the devices: ' + JSON.stringify(merged.devices));
  const fromLaptop = merged.replies.filter(r => merged.sessions[r[7]].device === laptopIndex);
  if (fromLaptop.length !== 2 || Math.abs(fromLaptop.reduce((sum, r) => sum + r[1], 0) - 0.75) > 1e-9) fail('Usage from the laptop is wrong: ' + JSON.stringify(fromLaptop));
  if ((await woke.call('usageShare', 'laptop-1')).others.length !== 0 || (await woke.call('usageShare', 'desk')).others.length !== 1) fail('usageShare should leave out the asking device\'s own usage');
  if (!require('node:fs').existsSync(join(root, 'data', 'usage', 'laptop-1.json'))) fail('Usage from the laptop was not saved');

  // The chat stops once nobody has it open: closed by every client that joined it.
  await woke.call('closeChat', chatId);
  if ((await woke.call('running')).length !== 1) fail('Chat stopped while another client still had it open');
  await reloaded.call('closeChat', chatId);
  await until(async () => (await woke.call('running')).length === 0, 'Chat did not stop when closed');
  console.log('Texture server test passed');
}

main().then(() => 0, error => { console.error(error); return 1; }).then(code => {
  server.kill();
  rmSync(root, { recursive: true, force: true });
  process.exit(code);
});
