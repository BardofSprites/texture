// Connectors: the MCP servers Pi can use (what `pi mcp` does), with Pi's own code for its mcp.json, connections and
// sign-ins. Texture manages your own (user) mcp.json; a project's .pi/mcp.json is left to Pi.
// Run as Node (ELECTRON_RUN_AS_NODE): mcp.mjs <pi package dir> <command> [name]
//   list            the servers, without connecting: { supported, servers, errors }
//   check           connects to each one that is on: { states: { [name]: { state, tools, error } } }
//                   state is Pi's (connected, needs-auth, failed), or needs-key: it takes no sign-in, only a key in
//                   `header`, and `rejected` says it turned down the one it has
//   key <name>      a new key for one, as JSON on stdin: { header, key }
//   config <name>   its entry in mcp.json, with <saved-1>, <saved-2>… where its keys are: { config, revision }
//   edit <name>     an edited entry, as JSON on stdin: { config, revision }; what is still <saved-…> keeps its key
//   add | toggle    what to add or switch, as JSON on stdin (keys never go on the command line)
//   remove <name>, logout <name>
//   login <name>    talks in JSON lines while it runs, as login.mjs does
// Pi keeps the credentials (mcp-auth.json, mcp.json); nothing secret is printed.
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
// The header a server's key is in: Authorization, or one that sounds like it.
const keyHeader = headers => { const names = Object.keys(headers ?? {}); return names.find(h => /^authorization$/i.test(h)) ?? names.find(h => /key|token|auth|secret/i.test(h)); };
// Whether a server that wants a login offers one Pi can do: it says where its sign-in is, and lets an app it has not
// met introduce itself. Only a clear no counts; anything else (it is down, say) is left to signing in to find out.
async function takesSignIn(serverUrl, resourceMetadataUrl) {
  const signal = AbortSignal.timeout(10_000), server = new URL(serverUrl), path = url => url.pathname.replace(/\/$/, '');
  const get = async url => {
    const response = await fetch(url, { signal, headers: { accept: 'application/json' } });
    if (response.ok) return response.json().catch(() => null);
    if (response.status >= 500 && response.status !== 502) throw Error('HTTP ' + response.status);
    return null;
  };
  const first = async urls => { for (const url of new Set(urls)) { const found = await get(url); if (found) return found; } return null; };
  try {
    const resource = await first(resourceMetadataUrl ? [String(resourceMetadataUrl)]
      : [server.origin + '/.well-known/oauth-protected-resource' + path(server), server.origin + '/.well-known/oauth-protected-resource']);
    const issuer = new URL(resource?.authorization_servers?.[0] ?? server.origin), at = path(issuer);
    const login = await first([issuer.origin + '/.well-known/oauth-authorization-server' + at, issuer.origin + '/.well-known/openid-configuration' + at, issuer.origin + at + '/.well-known/openid-configuration']);
    if (login) return !!(login.registration_endpoint || login.client_id_metadata_document_supported);
    // Older servers say nothing, and register apps at /register.
    const register = await fetch(new URL('/register', issuer), { signal, redirect: 'manual' });
    return ![401, 403, 404].includes(register.status) && !(register.headers.get('content-type') ?? '').includes('text/html') && !(register.status >= 300 && register.status < 400);
  } catch { return true; }
}
// An entry to edit, without its keys: every literal header and environment value, a client secret, what follows a ? in
// an address, a password in one, and what a flag such as --api-key is given. ${VAR} and !command only point at a key.
const points = value => /^\s*!|^(?:[\w-]+ )?\$(?:\{\w+\}|\w+)$/.test(value);
const secretFlag = /^--?[\w-]*(?:key|token|secret|password|auth)[\w-]*$/i;
function hideKeys(config) {
  const saved = [], hide = value => value === '' ? value : '<saved-' + saved.push(value) + '>';
  const inAddress = value => value.replace(/^(\w[\w+.-]*:\/\/[^/?#\s:@]*:)([^/?#\s@]+)(?=@)/, (_, before, password) => before + hide(password))
    .replace(/([?&][^=&#\s]*=)([^&#\s]+)/g, (_, before, given) => before + hide(given));
  const literals = values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, typeof value !== 'string' || points(value) ? value : hide(value)]));
  const shown = structuredClone(config);
  if (typeof shown.url === 'string') shown.url = inAddress(shown.url);
  for (const part of ['headers', 'env']) if (shown[part] && typeof shown[part] === 'object') shown[part] = literals(shown[part]);
  if (typeof shown.oauth?.clientSecret === 'string' && !points(shown.oauth.clientSecret)) shown.oauth.clientSecret = hide(shown.oauth.clientSecret);
  if (Array.isArray(shown.args)) shown.args = shown.args.map((arg, at, all) => {
    if (typeof arg !== 'string') return arg;
    const [, flag, given] = /^([^=\s]+)=([\s\S]+)$/.exec(arg) ?? [];
    if (flag && secretFlag.test(flag)) return flag + '=' + hide(given);
    if (at && secretFlag.test(all[at - 1]) && !arg.startsWith('-')) return hide(arg);
    return inAddress(arg);
  });
  return { shown, saved };
}
function putKeysBack(value, saved) {
  if (typeof value === 'string') return value.replace(/<saved-(\d+)>/g, (mark, n) => saved[n - 1] ?? fail('There is no saved key for ' + mark + '. Write the key there instead.'));
  if (Array.isArray(value)) return value.map(item => putKeysBack(item, saved));
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, putKeysBack(item, saved)])) : value;
}
const entryInFile = () => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).mcpServers[name];
const revisionOf = config => createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16);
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
      let timer, refused;
      const late = new Promise(resolve => { timer = setTimeout(resolve, checkTimeout, true); });
      const timedOut = await Promise.race([connection.getClient().then(() => false, error => { refused = error; return false; }), late]);
      clearTimeout(timer);
      const state = { state: timedOut ? 'failed' : connection.state, tools: connection.tools.map(tool => tool.name) };
      if (timedOut) state.error = 'It did not answer within ' + checkTimeout / 1000 + ' seconds.';
      else if (connection.state !== 'connected' && connection.error) state.error = clean(connection.error);
      if (!timedOut && entry.config.url && connection.state !== 'connected') {
        const header = keyHeader(entry.config.headers), status = refused?.status ?? refused?.cause?.status ?? (/requires authentication|\b401\b/i.test(connection.error ?? '') ? 401 : /\b403\b/.test(connection.error ?? '') ? 403 : undefined); // Pi keeps only the words
        const wantsLogin = connection.state === 'needs-auth' || status === 401 || (header && (status === 403
          || /status 400\b.*(?:authorization|api.?key|token|credential)/is.test(connection.error ?? ''))); // GitHub's answer to one cut short
        if (wantsLogin && (!connection.oauthUrl || !(entry.config.oauth?.clientId || await takesSignIn(entry.config.url, connection.challenge?.resourceMetadataUrl)))) {
          delete state.error;
          Object.assign(state, { state: 'needs-key', header: header ?? 'Authorization', rejected: !!header });
        }
      }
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
  } else if (command === 'config') {
    find();
    const config = entryInFile();
    send({ config: hideKeys(config).shown, revision: revisionOf(config) });
  } else if (command === 'edit') {
    find();
    const was = entryInFile(), { config, revision } = await input();
    // The marks are numbered by what is in the file, so they only hold while it is the same.
    if (revision !== revisionOf(was)) fail('This connector was changed meanwhile. Close this and open Edit again.');
    const edited = putKeysBack(config, hideKeys(was).saved);
    const valid = validateMcpServerConfig(name, edited);
    if (typeof valid === 'string') fail(valid.charAt(0).toUpperCase() + valid.slice(1));
    addMcpServerConfig(file, name, edited); // in place of the one there
    try { chmodSync(file, 0o600); } catch {}
    send({ done: true });
  } else if (command === 'key') {
    find();
    const { header, key } = await input();
    const config = entryInFile();
    const headers = { ...config.headers }, old = keyHeader(headers), was = headers[old];
    delete headers[old];
    for (const same of Object.keys(headers)) if (same.toLowerCase() === header.toLowerCase()) delete headers[same];
    // Authorization says what kind of key it is: the same kind as before, or Bearer, unless you typed one.
    const kind = /^authorization$/i.test(old ?? '') && /^([\w-]+) \S/.exec(was)?.[1] || 'Bearer';
    headers[header] = /^authorization$/i.test(header) && !/\s/.test(key) ? kind + ' ' + key : key;
    const valid = validateMcpServerConfig(name, { ...config, headers });
    if (typeof valid === 'string') fail(valid);
    addMcpServerConfig(file, name, { ...config, headers }); // in place of the one there
    try { chmodSync(file, 0o600); } catch {}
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
