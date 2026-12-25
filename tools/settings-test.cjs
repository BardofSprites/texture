// Tests Pi's chat settings (chatSettings in packages.mjs) with a real Pi and a stand-in model, in throwaway folders: that
// they are saved as Pi does, and do what they say. Uses the pi on PATH, or TEXTURE_PI. Run with: npm run test:settings
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { fakeModel } = require('./fake-model.cjs');

const root = mkdtempSync(join(tmpdir(), 'texture-settings-test-'));
const agentDir = process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
const work = join(root, 'work'), file = join(agentDir, 'settings.json');
mkdirSync(join(work, '.pi'), { recursive: true });
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(check, message, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const found = await check(); if (found) return found; await wait(20); }
  throw Error(typeof message === 'function' ? message() : message);
}
const same = (a, b, message) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw Error(message + ': ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b)); };
const refused = async (promise, message) => { if (await promise.then(() => true, () => false)) throw Error(message); };

async function main() {
  // A cache that lasts 12 seconds, which Pi renews after 2, and prices that make it worth it.
  const model = await fakeModel(agentDir, { auto: 20, promptTokens: 15000, model: { promptCache: { short: 12 }, cost: { input: 100, output: 0, cacheRead: 1, cacheWrite: 0 } } }), { requests } = model;
  const { createBackend } = require('../backend.cjs');
  const backend = createBackend({ dataDir: join(root, 'data'), keepChats: true });
  const events = [], client = backend.connect(e => events.push(e)), calls = client.handlers;
  client.setWorkspace(work);
  const saved = () => JSON.parse(readFileSync(file, 'utf8'));
  const write = settings => writeFileSync(file, JSON.stringify(settings));

  // Read as Pi does, and saved beside what else is there.
  const { usual, ...first } = await calls.chatSettings(); // Pi 1.5 keeps the cache warm only while it works; newer ones between messages too
  same(first, { ...usual, inProject: [] }, 'Defaults');
  if (!usual.compaction || !['streaming', 'idle'].includes(usual.cacheWarming)) throw Error('Defaults: ' + JSON.stringify(usual));
  const byHand = { defaultProvider: 'fake', defaultModel: 'fake', shellCommandPrefix: 'sleep 4', compaction: { reserveTokens: 90000, keepRecentTokens: 10 }, cacheWarming: 'sometimes' };
  write(byHand);
  same((await calls.chatSettings()).cacheWarming, usual.cacheWarming, 'A value Pi doesn’t know');
  same(await calls.setChatSettings({ compaction: false }), { compaction: false, cacheWarming: usual.cacheWarming, usual, inProject: [] }, 'After a change');
  same(saved(), { ...byHand, compaction: { ...byHand.compaction, enabled: false } }, 'The settings file');
  await refused(calls.setChatSettings({ compaction: 'no' }), 'A wrong compaction setting was saved');
  await refused(calls.setChatSettings({ cacheWarming: 'always' }), 'A wrong cache setting was saved');

  // A project's own setting counts once the project is trusted.
  writeFileSync(join(work, '.pi', 'settings.json'), JSON.stringify({ compaction: { enabled: true } }));
  same((await calls.chatSettings()).inProject, [], 'An untrusted project');
  writeFileSync(join(agentDir, 'trust.json'), JSON.stringify({ [work]: true }));
  same(await calls.chatSettings(), { compaction: false, cacheWarming: usual.cacheWarming, usual, inProject: ['compaction'] }, 'A trusted project');
  rmSync(join(work, '.pi', 'settings.json')); rmSync(join(agentDir, 'trust.json'));

  // A file Pi can't read is left as it is.
  writeFileSync(file, '{ "compaction": ');
  await refused(calls.chatSettings(), 'A broken settings file was read');
  await refused(calls.setChatSettings({ compaction: true }), 'A broken settings file was saved');
  same(readFileSync(file, 'utf8'), '{ "compaction": ', 'The broken file');

  // Summaries, with a limit that every message here is over: none while off, one once it is on, in the same open chat.
  write({ ...byHand, compaction: { ...byHand.compaction, enabled: false }, cacheWarming: 'off' });
  const id = randomUUID(), of = type => events.filter(e => e.type === type).length;
  const say = async text => { const n = of('agent_settled'); await calls.prompt(id, text); await until(() => of('agent_settled') > n, 'No answer to ' + text); };
  await calls.openChat(id);
  await until(() => events.some(e => e.command === 'get_state'), 'Pi did not start');
  await say('one'); await say('two');
  same(of('compaction_start'), 0, 'Summaries while off');
  await calls.setChatSettings({ compaction: true });
  await until(() => events.some(e => e.command === 'set_auto_compaction' && e.success), 'The open chat was not told');
  await say('three');
  await until(() => events.some(e => e.type === 'compaction_end' && e.result?.summary), 'No summary once on');
  await calls.setChatSettings({ compaction: false });
  await until(() => events.filter(e => e.command === 'set_auto_compaction').length === 2, 'The open chat was not told again');
  const summaries = of('compaction_start');
  await say('four');
  same(of('compaction_start'), summaries, 'Summaries once off again');
  same(saved().compaction, { ...byHand.compaction, enabled: false }, 'What the open chat saved');

  // The cache is kept warm (requests for a single token) only when set to, from the next chat on.
  const warmed = async () => { const from = requests.length; await say('hello'); await wait(3500); return requests.slice(from).some(r => r.maxTokens === 1); };
  const next = async () => { const n = events.filter(e => e.command === 'new_session').length; await calls.rpc(id, randomUUID(), 'new_session'); await until(() => events.filter(e => e.command === 'new_session').length > n, 'No new chat'); };
  same(await warmed(), false, 'Warming while off');
  await calls.setChatSettings({ cacheWarming: 'idle' });
  same(await warmed(), false, 'Warming in the open chat');
  await next();
  same(await warmed(), true, 'Warming in the next chat');
  await calls.setChatSettings({ cacheWarming: 'streaming' });
  await next();
  same(await warmed(), false, 'Warming after the reply, when only for while Pi works');
  const from = requests.length;
  await say('use a tool'); // which takes 4 seconds: see shellCommandPrefix
  same(requests.slice(from).some(r => r.maxTokens === 1), true, 'Warming while Pi works');
  await calls.closeChat(id);
  backend.stopAll?.();
  model.close();
  console.log('Settings test passed');
}
main().then(() => 0, error => { console.error(error); return 1; }).then(async code => { await wait(300); rmSync(root, { recursive: true, force: true }); process.exit(code); });
