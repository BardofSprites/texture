// Tests the message queue (queue.cjs) with a real Pi and a stand-in model, in throwaway folders. Uses the pi on PATH, or
// TEXTURE_PI. Run with: npm run test:queue
const { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { fakeModel } = require('./fake-model.cjs');

const root = mkdtempSync(join(tmpdir(), 'texture-queue-test-'));
const agentDir = process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
const work = join(root, 'work'), dataDir = join(root, 'data');
mkdirSync(work); mkdirSync(join(agentDir, 'extensions'), { recursive: true });
writeFileSync(join(agentDir, 'extensions', 'hello.ts'), 'export default pi => { pi.registerCommand("hello", { description: "x", handler: async (args, ctx) => ctx.ui.notify("hello " + args) }); };');
const fail = message => { throw Error(message); };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(check, message, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const found = await check(); if (found) return found; await wait(20); }
  fail(typeof message === 'function' ? message() : message);
}
const same = (a, b, message) => { if (JSON.stringify(a) !== JSON.stringify(b)) fail(message + ': ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b)); };

async function main() {
  const model = await fakeModel(agentDir), { requests } = model;
  const { createBackend } = require('../backend.cjs');
  const backend = createBackend({ dataDir, keepChats: true });
  const connect = () => { const events = []; const client = backend.connect(e => events.push(e)); client.handlers.events = events; client.setWorkspace(work); return client.handlers; };
  const a = connect(), b = connect(); // two clients on the same chat
  const id = randomUUID();
  const queueOf = c => c.events.findLast(e => e.type === 'texture_queue')?.queue ?? { held: false, items: [] };
  const texts = c => queueOf(c).items.map(i => i.text);
  const asked = n => until(() => requests[n], () => 'No request ' + n + ': ' + JSON.stringify(requests.map(r => r.users)) + JSON.stringify(queueOf(a)));
  const item = text => queueOf(a).items.find(i => i.text === text)?.id;
  const settled = () => a.events.filter(e => e.type === 'agent_settled');
  let n = 0;
  await a.openChat(id);
  await until(() => a.events.some(e => e.command === 'get_state'), 'Pi did not start');
  await b.attachChat(id);

  // Sent while Pi works: they wait, for every client, and go out in order. The chat stays busy in between.
  await a.prompt(id, 'one');
  await a.prompt(id, 'two'); // before Pi has even answered the first
  await asked(0);
  await b.prompt(id, 'three', [{ type: 'image', mimeType: 'image/png', name: 'dot.png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }]);
  same(texts(a), ['two', 'three'], 'Queue'); same(texts(b), ['two', 'three'], 'The other client’s queue');
  same(queueOf(a).items[1].images, 1, 'Images of a queued message');
  requests[0].text('1');
  await asked(1);
  same(requests[1].users.at(-1), 'two', 'Second message');
  if (!settled()[0].queued || !(await a.running())[0].busy) fail('The chat did not stay busy with a queued message');
  requests[1].text('2');
  await asked(2);
  same([requests[2].users.at(-1).split('\n')[0], requests[2].images], ['three', 1], 'Third message and its image');
  same(texts(a), [], 'Queue after sending');
  if (readdirSync(join(dataDir, 'queues')).length) fail('A sent queue is still on disk');

  // Taking one out, and steering another into the work: Pi reads it after the tool call, before the rest.
  for (const text of ['four', 'five', 'six']) await a.prompt(id, text);
  const five = item('five');
  same((await b.queue(id, 'take', five)).message, 'five', 'Taken message');
  same(await a.queue(id, 'take', five), null, 'Taking it twice');
  await a.queue(id, 'steer', item('six'));
  await until(() => queueOf(a).items.find(i => i.text === 'six').going, 'Steering did not show');
  requests[2].tool('echo hi');
  await asked(3);
  same(requests[3].users.at(-1), 'six', 'Steered message');
  same(texts(a), ['four'], 'Queue after steering');

  // Stop: the queue stays and waits, also what was steered but not read yet.
  await a.queue(id, 'steer', item('four'));
  await a.prompt(id, 'seven');
  await until(() => queueOf(a).items[0]?.going, 'Steering did not show');
  await wait(200);
  n = settled().length;
  await a.abort(id);
  await until(() => settled().length > n, 'Stop did not stop');
  await until(() => queueOf(a).held && !queueOf(a).items.some(i => i.going), 'The steered message did not come back: ' + JSON.stringify(queueOf(a)));
  same(texts(a), ['four', 'seven'], 'Queue after Stop');
  if (settled().at(-1).queued || (await a.running())[0].busy) fail('The chat is still busy after Stop');
  await wait(400);
  same(requests.length, 4, 'Requests after Stop');

  // It comes back when the chat is opened again (here, after Pi went away), and still waits.
  const file = (await a.running())[0].sessionFile;
  if (!existsSync(file)) fail('No session file');
  a.closeChat(id); b.closeChat(id);
  const again = randomUUID();
  const later = createBackend({ dataDir, keepChats: true }).connect(e => a.events.push(e));
  later.setWorkspace(work);
  const c = later.handlers;
  await c.sessions();
  await c.openChat(again);
  await until(() => a.events.some(e => e.chatId === again && e.command === 'get_state'), 'Pi did not start again');
  await c.rpc(again, randomUUID(), 'switch_session', { sessionPath: file });
  await until(() => a.events.some(e => e.chatId === again && e.command === 'switch_session'), 'The chat did not open');
  await c.rpc(again, randomUUID(), 'get_state');
  await until(() => a.events.some(e => e.type === 'texture_queue' && e.chatId === again), 'The queue did not come back');
  same((await c.attachChat(again)).queue.items.map(i => i.text), ['four', 'seven'], 'Queue for a client that joins');

  // A new message goes first, and the rest follow.
  await c.prompt(again, 'eight');
  await asked(4);
  same(requests[4].users.at(-1), 'eight', 'Message after Stop');
  // A failed reply holds the queue too.
  requests[4].fail();
  await until(() => queueOf(a).held, 'A failed reply did not hold the queue');
  await wait(300);
  same(requests.length, 5, 'Requests after a failure');
  // Sending one of them now sets the queue going.
  await c.queue(again, 'steer', item('seven'));
  await asked(5);
  same(requests[5].users.at(-1), 'seven', 'Message sent from the queue');
  // Slash commands wait their turn as well.
  await c.prompt(again, '/hello there');
  requests[5].text('7');
  await asked(6);
  same(requests[6].users.at(-1), 'four', 'Last waiting message');
  requests[6].text('4');
  await until(() => a.events.some(e => e.method === 'notify' && e.message === 'hello there'), 'The queued command did not run');
  await until(() => !queueOf(a).items.length, 'The command stayed in the queue');

  // Typed right after Stop, before Pi has stopped: it goes next.
  await c.prompt(again, 'nine'); await asked(7);
  await c.prompt(again, 'ten');
  const stop = c.abort(again); await c.prompt(again, 'eleven'); await stop;
  await asked(8);
  same(requests[8].users.at(-1), 'eleven', 'Message typed while stopping');

  // Compacting: messages wait for it.
  requests[8].text('11'); await asked(9); requests[9].text('10');
  await until(async () => !(await c.running())[0].busy, 'Did not finish');
  await c.rpc(again, randomUUID(), 'compact', {});
  await c.prompt(again, 'twelve');
  same(texts(a), ['twelve'], 'Queue while compacting');
  let i = 10;
  await until(() => { for (; i < requests.length; i++) { if (requests[i].users.at(-1) === 'twelve') return true; requests[i].text('Summary'); } }, 'The message did not go out after compacting');
  requests[i].text('12');
  await until(async () => !(await c.running())[0].busy, 'Did not finish');
  same(queueOf(a).items, [], 'Queue at the end');
  c.closeChat(again);
  model.close();
  console.log('Texture queue test passed');
}
main().then(() => 0, error => { console.error(error); return 1; }).then(async code => { await wait(500); rmSync(root, { recursive: true, force: true }); process.exit(code); });
