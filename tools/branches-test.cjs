// Tests a chat's branches (branches.cjs, queue.cjs, pi/branches.mjs) with a real Pi and a stand-in model, in throwaway
// folders. Uses the pi on PATH, or TEXTURE_PI. Run with: npm run test:branches
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { fakeModel } = require('./fake-model.cjs');

const root = mkdtempSync(join(tmpdir(), 'texture-tree-test-'));
const agentDir = process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
const work = join(root, 'work');
mkdirSync(work);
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
  const backend = createBackend({ dataDir: join(root, 'data'), keepChats: true });
  const connect = () => { const events = []; const client = backend.connect(e => events.push(e)); client.setWorkspace(work); return { ...client.handlers, events }; };
  const a = connect(), b = connect();
  let id = randomUUID(), n = 0;
  const open = async () => { await a.openChat(id); await until(() => a.events.some(e => e.chatId === id && e.command === 'get_state'), 'Pi did not start'); };
  const asked = async () => { await until(() => requests[n], () => 'No request ' + n + ': ' + JSON.stringify(requests.map(r => r.users)) + JSON.stringify(a.events.slice(-4))); return requests[n++]; };
  const idle = () => until(async () => !(await a.running()).find(r => r.chatId === id).busy, 'Did not finish');
  const say = async (text, branch, answer = 'Re: ' + text) => { await a.prompt(id, text, [], undefined, branch); (await asked()).text(answer); await idle(); };
  const tree = () => a.branches(id);
  const find = async text => (await tree()).nodes.find(x => x.text === text) ?? fail('No message ' + text);
  const path = async () => { const { nodes, here } = await tree(), out = []; for (let x = nodes.find(y => y.id === here); x; x = nodes.find(y => y.id === x.parent)) out.unshift(x.text); return out; };
  const queueOf = () => b.events.findLast(e => e.type === 'texture_queue' && e.chatId === id)?.queue ?? { held: false, items: [] };
  const before = async (text, summarize) => { const { id: at } = await find(text); return { id: at, node: at, summarize }; };
  const after = async text => { const x = await find(text); return { id: x.tip, node: x.id }; };
  await open();
  same((await tree()).moves, true, 'Pi can move');
  await say('one'); await say('two'); await say('three');

  // Another version of a message: Pi goes before it, and nothing of the first is lost.
  await say('two B', await before('two'));
  same(requests[n - 1].users, ['one', 'two B'], 'What the model saw');
  same(await path(), ['one', 'two B'], 'Pi’s branch');
  same((await find('two')).after, (await find('two B')).after, 'Versions follow the same entry');
  const moved = b.events.findLast(e => e.type === 'texture_branch');
  same([moved.was.length, moved.path.length], [3, 1], 'What other clients hear');
  const seen = b.events.find(e => JSON.stringify(e).includes('texture-branch') || e.command === 'get_entries');
  if (seen) fail('Clients saw Texture talking to Pi: ' + JSON.stringify(seen).slice(0, 300));

  // Going on in the first version, from the end it was left at.
  await say('four', await after('three'));
  same(requests[n - 1].users, ['one', 'two', 'three', 'four'], 'Going on in the first version');
  same((await a.branchMessages(id, (await find('two B')).tip, (await find('two B')).id)).map(m => m.role), ['user', 'assistant'], 'Messages of the other version');
  // The very first message has versions too.
  await say('one B', await before('one'));
  same([requests[n - 1].users, (await tree()).nodes.filter(x => x.after === null).length], [['one B'], 2], 'Another first message');

  // While Pi works: it waits its turn, reading goes on, and names can be given.
  await a.prompt(id, 'busy'); const busy = await asked();
  await a.prompt(id, 'plain'); await b.prompt(id, 'two C', [], undefined, await before('two'));
  same(queueOf().items.map(i => [i.text, !!i.branch]), [['plain', false], ['two C', true]], 'Queue');
  await a.nameBranch(id, (await find('two')).id, 'First try');
  same((await find('two')).label, 'First try', 'Name');
  busy.text('ok'); (await asked()).text('ok');
  const queued = await asked();
  same(queued.users, ['one', 'two C'], 'Queued version');
  // Send, on one that waits: the work stops, and it goes at once; what waited goes on after it.
  await a.prompt(id, 'later'); await a.prompt(id, 'two D', [], undefined, await before('two'));
  await a.queue(id, 'steer', queueOf().items.find(i => i.text === 'two D').id);
  const sent = await asked();
  same(sent.users, ['one', 'two D'], 'Version sent from the queue');
  await until(() => queued.gone, 'The work went on');
  sent.text('ok');
  const rest = await asked();
  same(rest.users, ['one', 'two D', 'later'], 'The rest of the queue');
  // Taken back to edit, it still knows where it goes.
  const target = await before('two');
  await a.prompt(id, 'two E', [], undefined, target);
  same((await a.queue(id, 'take', queueOf().items[0].id)).branch.node, target.node, 'Branch of a message taken back');
  rest.text('ok'); await idle();
  await a.nameBranch(id, (await find('two')).id, '');
  same((await find('two')).label, undefined, 'Name taken away');

  // A summary of the branch left goes along; stopping it leaves everything as it was.
  const was = await path();
  let stopped = a.prompt(id, 'two F', [], undefined, await before('two', true)).then(() => fail('It went out'), e => e.message);
  await until(() => queueOf().summing, 'Clients do not see the summary being written');
  await asked(); await wait(200); await a.abort(id);
  same(await stopped, 'Stopped', 'Stopping a summary');
  same(await path(), was, 'Place after stopping');
  await idle();
  const going = a.prompt(id, 'two G', [], undefined, await before('two', true));
  (await asked()).text('The gist');
  await going;
  if (queueOf().summing) fail('Still summing up');
  (await asked()).text('ok'); await idle();
  const { summary } = await find('two G'), left = (await tree()).nodes.find(x => x.id === summary.from);
  same([/The gist/.test(summary.text), left.text], [true, 'later'], 'Summary');
  // One that fails while queued: it stays, the queue waits, and the chat is not busy.
  await a.prompt(id, 'more'); const more = await asked();
  await a.prompt(id, 'two H', [], undefined, await before('two', true));
  more.text('ok'); (await asked()).fail();
  await until(() => queueOf().held && b.events.findLast(e => e.command === 'prompt')?.success === false, 'A failed summary went unseen', 40000);
  same([queueOf().items.map(i => i.text), (await a.running())[0].busy], [['two H'], false], 'After a failed summary');
  await a.queue(id, 'take', queueOf().items[0].id);

  // Files Pi changed, not those of a failed edit.
  await a.prompt(id, 'files');
  (await asked()).tool('', 'write', { path: 'new.txt', content: 'x' });
  (await asked()).tool('', 'edit', { path: 'missing.txt', edits: [{ oldText: 'a', newText: 'b' }] });
  (await asked()).text('ok'); await idle();
  same((await find('files')).files, ['new.txt'], 'Files');

  // A monitor goes on when Pi changes branches: what it printed stays with the version it came in, and the rest comes to
  // the one Pi is on.
  const go = name => writeFileSync(join(work, name), ''), watched = () => b.events.findLast(e => e.type === 'texture_monitors')?.monitors.length;
  await a.prompt(id, 'watch');
  (await asked()).tool('', 'monitor', { action: 'start', name: 'Steps', command: 'until [ -f go1 ]; do sleep .1; done; echo first; until [ -f go2 ]; do sleep .1; done; echo second' });
  (await asked()).text('ok'); await idle();
  go('go1');
  const first = await asked();
  same(/\nfirst\n/.test(first.users.at(-1)), true, 'What the monitor printed');
  first.text('ok'); await idle();
  await say('watch B', await before('watch'));
  same(watched(), 1, 'The monitor in another version');
  go('go2');
  const second = await asked();
  same([/\nsecond\n/.test(second.users.at(-1)), second.users.includes('watch B'), second.users.some(u => /\nfirst\n/.test(u))], [true, true, false], 'Its end');
  second.text('ok'); await idle();
  const printed = async text => { const x = await find(text); return (await a.branchMessages(id, x.tip, x.id)).filter(m => m.customType === 'texture-monitor').flatMap(m => m.details.events.flatMap(e => e.lines)); };
  same([await printed('watch'), await printed('watch B')], [['first'], ['second']], 'Output in each version');

  // Opened again: the last message's branch. A fork of another branch copies that one.
  const { sessionFile } = (await a.running())[0], other = await after('four'), here = await path();
  a.closeChat(id); b.closeChat(id);
  id = randomUUID(); await a.sessions(); await open();
  const rpc = async (type, params) => { const r = randomUUID(); await a.rpc(id, r, type, params); return until(() => a.events.find(e => e.id === r), type); };
  await rpc('switch_session', { sessionPath: sessionFile });
  same(await path(), here, 'Branch after opening again');
  await a.goToBranch(id, other.id); await rpc('clone');
  same([await path(), (await tree()).nodes.length], [['one', 'two', 'three', 'four'], 4], 'Fork of another branch');
  await a.closeChat(id);
  model.close();
  console.log('Texture branches test passed');
}
main().then(() => 0, error => { console.error(error); return 1; }).then(async code => { await wait(500); rmSync(root, { recursive: true, force: true }); process.exit(code); });
