// Connectors: the MCP servers Pi can use (what `pi mcp` does), with Pi's own code for its mcp.json, connections and
// sign-ins. Texture manages your own (user) mcp.json; a project's .pi/mcp.json is left to Pi.
// Run as Node (ELECTRON_RUN_AS_NODE): mcp.mjs <pi package dir> <command> [name]
//   list            the servers, without connecting: { supported, servers, errors }
//   check           connects to each one that is on: { states: { [name]: { state, tools, error } } }
//   add | toggle    what to add or switch, as JSON on stdin (keys never go on the command line)
//   remove <name>, logout <name>
//   login <name>    talks in JSON lines while it runs, as login.mjs does
// Pi keeps the credentials (mcp-auth.json, mcp.json); nothing secret is printed.
import { chmodSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';

const [piDir, command, name] = process.argv.slice(2);
const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
const file = join(agentDir, 'mcp.json');
const checkTimeout = 25_000;
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
// An address can carry a key after its ?, so that part is never shown.
const clean = text => String(text).replace(/(https?:\/\/[^\s?"']+)\?[^\s"']*/g, '$1').slice(0, 2000);
const fail = error => { send({ error: clean(error?.message ?? error) }); process.exit(1); };
const load = path => import(pathToFileURL(join(piDir, 'dist', ...path.split('/'))).href);

// Where a server is, short and without its arguments, which can hold keys: an address, or "npx some-package".
function where(config) {
  if (config.url) return clean(config.url);
  const [first] = (config.args ?? []).filter(arg => arg !== '-y' && arg !== '--yes');
  return config.command + (first && !first.startsWith('-') ? ' ' + first : '');
}
// Pi names a server's tools after it with - as _, so two names that differ only in that would clash.
const sameName = (a, b) => a.replaceAll('-', '_') === b.replaceAll('-', '_');
const input = async () => {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return JSON.parse(text);
};

try {
  if (!existsSync(join(piDir, 'dist', 'extensions', 'mcp', 'config.js'))) {
    if (command === 'list') { send({ supported: false, servers: [], errors: [] }); process.exit(0); }
    fail('This Pi has no connectors yet. Update Pi to use them.');
  }
  const { loadMcpConfig, addMcpServerConfig, removeMcpServerConfig, updateMcpServerConfig } = await load('extensions/mcp/config.js');
  const { validateMcpServerConfig } = await load('core/mcp-servers.js');
  const { createDefaultTransport, McpOAuthCredentialStore, McpServerConnection, McpServerLog, signInMcpServer } = await load('extensions/mcp/runtime.js');
  // These are Pi's own insides, which move between versions: say so at once, rather than fail halfway through.
  const parts = { loadMcpConfig, addMcpServerConfig, removeMcpServerConfig, updateMcpServerConfig, validateMcpServerConfig, createDefaultTransport, McpOAuthCredentialStore, McpServerConnection, McpServerLog, signInMcpServer };
  const gone = Object.keys(parts).filter(part => typeof parts[part] !== 'function');
  if (gone.length) fail('This version of Pi keeps its connectors in a way this Texture does not know (' + gone.join(', ') + '). Update Texture.');
  const { servers, errors } = loadMcpConfig({ agentDir, cwd: homedir(), projectTrusted: false });
  const credentials = new McpOAuthCredentialStore();
  const connect = entry => new McpServerConnection({
    entry, cwd: homedir(), createTransport: createDefaultTransport, credentials,
    log: new McpServerLog(join(agentDir, 'mcp.log')), onTools: () => {},
  });
  const find = () => servers.find(entry => entry.name === name) ?? fail('There is no connector named “' + name + '”.');

  if (command === 'list') {
    send({
      supported: true, errors: errors.map(clean),
      servers: servers.map(entry => {
        const url = connect(entry).oauthUrl; // set where the server can ask for a sign-in
        return { name: entry.name, kind: entry.config.url ? 'http' : 'stdio', where: where(entry.config), enabled: entry.config.enabled !== false, signedIn: !!(url && credentials.tokens(entry.name, url)) };
      }),
    });
  } else if (command === 'check') {
    const states = await Promise.all(servers.filter(entry => entry.config.enabled !== false).map(async entry => {
      // These send a model provider's token, which only a running Pi has.
      if (entry.config.auth?.provider) return [entry.name, { state: 'unchecked', tools: [] }];
      const connection = connect(entry);
      let timer;
      const late = new Promise(resolve => { timer = setTimeout(resolve, checkTimeout, true); });
      const timedOut = await Promise.race([connection.getClient().then(() => false, () => false), late]);
      clearTimeout(timer);
      const state = { state: timedOut ? 'failed' : connection.state, tools: connection.tools.map(tool => tool.name) };
      if (timedOut) state.error = 'It did not answer within ' + checkTimeout / 1000 + ' seconds.';
      else if (connection.state !== 'connected' && connection.error) state.error = clean(connection.error);
      await Promise.race([connection.close().catch(() => {}), new Promise(resolve => setTimeout(resolve, 5000))]);
      return [entry.name, state];
    }));
    send({ states: Object.fromEntries(states) });
  } else if (command === 'add') {
    const { name: added, config } = await input();
    const valid = validateMcpServerConfig(added, config);
    if (typeof valid === 'string') fail(valid.charAt(0).toUpperCase() + valid.slice(1));
    if (servers.some(entry => sameName(entry.name, added))) fail('There is already a connector named “' + added + '”.');
    addMcpServerConfig(file, added, valid);
    try { chmodSync(file, 0o600); } catch {} // it can hold keys
    send({ done: true });
  } else if (command === 'toggle') {
    for (const { name: changed, enabled } of await input()) updateMcpServerConfig(file, changed, { enabled });
    send({ done: true });
  } else if (command === 'remove' || command === 'logout') {
    const entry = find(), url = connect(entry).oauthUrl;
    if (url) credentials.remove(name, url);
    if (command === 'remove') removeMcpServerConfig(file, name);
    send({ done: true });
  } else if (command === 'login') {
    const connection = connect(find()), url = connection.oauthUrl;
    if (!url) fail('“' + name + '” does not take a sign-in.');
    const controller = new AbortController();
    let answer = null; // the pasted address being waited for
    createInterface({ input: process.stdin }).on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.abort || message.cancel) controller.abort();
      else if (message.id === '1' && typeof message.value === 'string') answer?.(message.value);
    }).on('close', () => controller.abort()); // Texture went away
    // Connecting first says whether a sign-in is needed, and how this server wants it.
    const connected = await connection.getClient().then(() => true, () => false);
    if (!connected) {
      if (connection.state !== 'needs-auth') fail(connection.error ?? 'Could not connect');
      await signInMcpServer({
        serverUrl: url, store: credentials.forServer(name, url), settings: connection.oauthSettings(), challenge: connection.challenge,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60_000)]),
        prompt: {
          showAuthorizationUrl: page => send({ event: { type: 'auth_url', url: page.href } }),
          promptForRedirectUrl: signal => new Promise(resolve => {
            if (signal.aborted) return resolve(undefined);
            answer = resolve;
            signal.addEventListener('abort', () => { send({ closed: '1' }); resolve(undefined); }, { once: true });
            send({ prompt: { id: '1', type: 'manual_code', message: 'Or paste the address the browser ended on' } });
          }),
        },
      });
      connection.challenge = undefined;
      send({ event: { type: 'progress', message: 'Connecting…' } });
      await connection.reconnect();
    }
    await connection.close().catch(() => {});
    send({ done: { providerId: name, type: 'oauth' } });
  } else fail('Unknown request');
  process.exit(0);
} catch (error) { fail(error); }
