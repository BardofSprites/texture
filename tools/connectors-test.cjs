// Connectors against a real Pi: mcp.mjs uses Pi's own code, which moves between versions, so npm test (whose
// connectors are pretend) cannot see it break. Every request runs in a throwaway Pi folder, with two small MCP servers
// made here: a program, and one on this computer that wants a sign-in.
//   npm run test:connectors                     the pi on PATH
//   npm run test:connectors -- <package dir>…   these ones
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { delimiter, join, resolve } = require('node:path');
const assert = require('node:assert/strict');

const name = '@earendil-works/pi-coding-agent';
function piOnPath() {
  for (const dir of process.env.PATH.split(delimiter)) {
    if (!dir || !existsSync(join(dir, 'pi'))) continue;
    const bin = realpathSync(join(dir, 'pi')), managed = join(bin, '..', '..', 'install');
    if (existsSync(join(managed, 'current-version'))) return join(managed, 'releases', readFileSync(join(managed, 'current-version'), 'utf8').trim(), 'node_modules', name);
    for (let up = resolve(bin, '..'); up !== resolve(up, '..'); up = resolve(up, '..')) {
      try { if (JSON.parse(readFileSync(join(up, 'package.json'), 'utf8')).name === name) return up; } catch {}
    }
    const match = readFileSync(bin, 'utf8').match(/(\/[^\s'"]+\/@earendil-works\/pi-coding-agent)(?=\/|\s|['"]|$)/);
    if (match) return match[1];
  }
  throw Error('There is no pi on PATH');
}

const answer = m => m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
  : m.method === 'tools/list' ? { tools: [{ name: 'say_hello', description: 'Hello', inputSchema: { type: 'object' } }] } : {};
if (process.argv[2] === '--program') { // the connector that is a program
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const m = JSON.parse(line);
    if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: answer(m) }) + '\n');
  });
} else main().catch(error => { console.error(error); process.exit(1); });

// One that wants a sign-in, as the hosted services do: an app registers itself, then swaps a code for a token.
// With only: 'keys' it has no sign-in, and takes the key "good", in a different place for each address.
async function signInServer({ only } = {}) {
  let base;
  const keys = { '/bearer': r => r.headers.authorization === 'Bearer good', '/basic': r => r.headers.authorization === 'Basic good', '/header': r => r.headers['x-api-key'] === 'good' };
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', part => { body += part; }).on('end', () => {
      const url = new URL(request.url, base);
      const json = (value, status = 200, headers = {}) => { response.writeHead(status, { 'content-type': 'application/json', ...headers }); response.end(JSON.stringify(value)); };
      if (only === 'keys') {
        if (!keys[url.pathname]) return json({}, 404);
        if (request.headers.authorization === 'Bearer cut') return json({ error: 'Authorization header is badly formatted' }, 400);
        if (!keys[url.pathname](request)) return json({ error: 'bad key' }, 401);
        if (request.method !== 'POST') { response.writeHead(405); return response.end(); }
        const m = JSON.parse(body);
        if (m.id === undefined) { response.writeHead(202); return response.end(); }
        return json({ jsonrpc: '2.0', id: m.id, result: answer(m) });
      }
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json({ resource: base + '/mcp', authorization_servers: [base] });
      if (url.pathname.startsWith('/.well-known/')) return json({ issuer: base, authorization_endpoint: base + '/authorize', token_endpoint: base + '/token', registration_endpoint: base + '/register', response_types_supported: ['code'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
      if (url.pathname === '/register') return json({ ...JSON.parse(body), client_id: 'texture-test' }, 201);
      if (url.pathname === '/authorize') {
        const back = new URL(url.searchParams.get('redirect_uri'));
        back.searchParams.set('code', 'code'); back.searchParams.set('state', url.searchParams.get('state'));
        response.writeHead(302, { location: back.href }); return response.end();
      }
      if (url.pathname === '/token') return json({ access_token: 'let-me-in', token_type: 'Bearer', expires_in: 3600 });
      if (request.headers.authorization !== 'Bearer let-me-in') return json({}, 401, { 'www-authenticate': 'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource"' });
      if (request.method !== 'POST') { response.writeHead(405); return response.end(); }
      const m = JSON.parse(body);
      if (m.id === undefined) { response.writeHead(202); return response.end(); }
      json({ jsonrpc: '2.0', id: m.id, result: answer(m) });
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  base = 'http://127.0.0.1:' + server.address().port;
  return { url: base + '/mcp', base, close: () => { server.closeAllConnections(); server.close(); } };
}

async function main() {
  const dirs = process.argv.slice(2);
  for (const dir of dirs.length ? dirs : [piOnPath()]) await testPi(dir);
}
async function testPi(piDir) {
  const { version } = JSON.parse(readFileSync(join(piDir, 'package.json'), 'utf8'));
  const keyed = await signInServer({ only: 'keys' }), agent = mkdtempSync(join(tmpdir(), 'texture-connectors-')), hosted = await signInServer();
  // One request to mcp.mjs, as backend.cjs makes it. onMessage sees each line while it runs (the sign-in's steps).
  const run = (args, input, onMessage) => new Promise((done, failed) => {
    const child = spawn(process.execPath, [join(__dirname, '..', 'mcp.mjs'), piDir, ...args], { env: { ...process.env, PI_CODING_AGENT_DIR: agent } });
    let out = '', err = '', last;
    const timer = setTimeout(() => { child.kill(); failed(Error(args.join(' ') + ' took too long. ' + err)); }, 40_000);
    child.stdout.on('data', part => {
      out += part;
      for (let end; (end = out.indexOf('\n')) >= 0; out = out.slice(end + 1)) { last = JSON.parse(out.slice(0, end)); onMessage?.(last); }
    });
    child.stderr.on('data', part => { err += part; });
    child.on('close', () => { clearTimeout(timer); last ? done(last) : failed(Error('No answer to ' + args.join(' ') + '. ' + err)); });
    if (input !== undefined) child.stdin.end(JSON.stringify(input));
  });
  const ok = async (...args) => { const result = await run(...args); assert.equal(result.error, undefined, args[0].join(' ') + ': ' + result.error); return result; };
  try {
    assert.deepEqual(await ok(['list']), { supported: true, servers: [], errors: [] });
    await ok(['add'], { name: 'a-program', config: { command: process.execPath, args: [__filename, '--program'], env: { SECRET: 'hidden-key' } } });
    await ok(['add'], { name: 'hosted', config: { url: hosted.url } });
    for (const taken of ['hosted', 'a_program']) assert.match((await run(['add'], { name: taken, config: { url: hosted.url } })).error, /already a connector/, taken);
    assert.ok((await run(['add'], { name: 'bad name', config: { url: hosted.url } })).error, 'a bad name was accepted');
    const list = await ok(['list']);
    assert.deepEqual(list.servers.map(s => [s.name, s.kind, s.enabled, s.signedIn]), [['a-program', 'stdio', true, false], ['hosted', 'http', true, false]]);
    assert.ok(!JSON.stringify(list).includes('hidden-key'), 'a key was shown');
    let { states } = await ok(['check']);
    assert.deepEqual([states['a-program'].state, states['a-program'].tools], ['connected', ['say_hello']], JSON.stringify(states));
    assert.equal(states.hosted.state, 'needs-auth', JSON.stringify(states));
    // The browser's part: opening the page comes straight back to the address Pi listens on.
    let opened;
    const signed = await ok(['login', 'hosted'], undefined, message => { if (message.event?.type === 'auth_url') opened = fetch(message.event.url).then(r => r.text()); });
    assert.ok(opened, 'no sign-in page'); await opened;
    assert.equal(signed.done?.providerId, 'hosted', JSON.stringify(signed));
    ({ states } = await ok(['check']));
    assert.deepEqual([states.hosted.state, states.hosted.tools], ['connected', ['say_hello']], JSON.stringify(states));
    assert.equal((await ok(['list'])).servers[1].signedIn, true);
    await ok(['toggle'], [{ name: 'a-program', enabled: false }]);
    assert.equal((await ok(['list'])).servers[0].enabled, false);
    await ok(['logout', 'hosted']);
    assert.equal((await ok(['list'])).servers[1].signedIn, false);
    for (const gone of ['a-program', 'hosted']) await ok(['remove', gone]);
    assert.deepEqual((await ok(['list'])).servers, []);
    // Ones that take a key and no sign-in: missing, turned down, then right. The kind of key and its header are kept.
    await ok(['add'], { name: 'none', config: { url: keyed.base + '/bearer' } });
    await ok(['add'], { name: 'bearer', config: { url: keyed.base + '/bearer', headers: { Authorization: 'Bearer old' } } });
    await ok(['add'], { name: 'cut', config: { url: keyed.base + '/bearer', headers: { Authorization: 'Bearer cut' } } });
    await ok(['add'], { name: 'basic', config: { url: keyed.base + '/basic', headers: { Authorization: 'Basic old' } } });
    await ok(['add'], { name: 'header', config: { url: keyed.base + '/header', headers: { 'X-Api-Key': 'old', 'X-Team': 'mine' }, enabled: true } });
    ({ states } = await ok(['check']));
    const want = (header, rejected) => ({ state: 'needs-key', tools: [], header, rejected });
    assert.deepEqual(states, { none: want('Authorization', false), bearer: want('Authorization', true), cut: want('Authorization', true), basic: want('Authorization', true), header: want('X-Api-Key', true) });
    for (const [which, header] of [['none', 'Authorization'], ['bearer', 'Authorization'], ['cut', 'Authorization'], ['basic', 'Authorization'], ['header', 'X-Api-Key']]) await ok(['key', which], { header, key: 'good' });
    ({ states } = await ok(['check']));
    assert.deepEqual(Object.values(states).map(s => s.state), Array(5).fill('connected'), JSON.stringify(states));
    assert.deepEqual(JSON.parse(readFileSync(join(agent, 'mcp.json'), 'utf8')).mcpServers.header.headers, { 'X-Team': 'mine', 'X-Api-Key': 'good' });
    // Editing: no key is shown, what still says <saved-…> keeps its key (even moved), and nothing bad is saved.
    const full = { command: 'run', args: ['--api-key=k-one', '--token', 'k-two', 'postgres://me:k-three@db/x', '-v'], env: { A: 'k-four', B: '${HOME}', C: '!cat x' }, enabled: false };
    await ok(['add'], { name: 'full', config: full });
    await ok(['add'], { name: 'web', config: { url: 'https://a.example/mcp?key=k-five&x=k-six', headers: { 'X-Key': 'k-seven' }, oauth: { clientId: 'me', clientSecret: 'k-eight' }, enabled: false } });
    const entry = which => JSON.parse(readFileSync(join(agent, 'mcp.json'), 'utf8')).mcpServers[which];
    for (const which of ['full', 'web']) {
      const before = entry(which), { config, revision } = await ok(['config', which]);
      assert.ok(!/k-(one|two|three|four|five|six|seven|eight)/.test(JSON.stringify(config)), 'a key was shown: ' + JSON.stringify(config));
      await ok(['edit', which], { config, revision });
      assert.deepEqual(entry(which), before, 'saving it unchanged changed it');
    }
    const { config, revision } = await ok(['config', 'full']);
    assert.equal(config.env.B, '${HOME}'); assert.equal(config.env.C, '!cat x');
    const moved = { ...config, args: ['-v'], env: { RENAMED: config.env.A, NEW: 'typed' }, timeout: 5 };
    for (const [bad, why] of [[{ ...config, env: { A: '<saved-99>' } }, /no saved key for <saved-99>/], [{ args: [] }, /./], [{ url: 'nonsense' }, /./]]) assert.match((await run(['edit', 'full'], { config: bad, revision })).error, why);
    assert.deepEqual(entry('full').env.A, 'k-four', 'a refused edit was saved');
    await ok(['edit', 'full'], { config: moved, revision });
    assert.deepEqual(entry('full'), { command: 'run', args: ['-v'], env: { RENAMED: 'k-four', NEW: 'typed' }, enabled: false, timeout: 5 });
    assert.match((await run(['edit', 'full'], { config: moved, revision })).error, /changed meanwhile/);
    // A connector already there, in a file someone wrote by hand, stays as it was.
    writeFileSync(join(agent, 'mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x', args: ['--key=1'], enabled: false } } }));
    await ok(['add'], { name: 'notion', config: { url: 'https://mcp.notion.com/mcp', headers: {} } });
    assert.deepEqual(JSON.parse(readFileSync(join(agent, 'mcp.json'), 'utf8')).mcpServers.mine, { command: 'x', args: ['--key=1'], enabled: false });
    console.log('Connectors work with Pi ' + version);
  } finally { hosted.close(); keyed.close(); rmSync(agent, { recursive: true, force: true }); }
}
