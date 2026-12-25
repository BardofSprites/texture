// Copying your Pi setup between this computer and a Texture server, either way: settings (with the packages they
// list), your own extensions, skills, prompts and themes, and the config files packages keep in Pi's folder.
// Installed packages are not copied: the side receiving the setup installs them itself (pi update --extensions), for
// its own system. Sessions, caches and Pi's own install stay where they are, and so do your sign-ins and API keys
// (auth.json, mcp-auth.json, and the keys in mcp.json) unless you include them. What only makes sense on one machine stays on it: its session folder and the
// packages it loads from a folder of its own.
const { execFile } = require('node:child_process');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { chmod, mkdir, readFile, readdir, stat } = require('node:fs/promises');
const { gunzipSync, gzipSync } = require('node:zlib');
const sync = require('./sync.cjs');

const agentDir = () => process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
// Never copied: what Pi rebuilds or keeps per machine.
const skipTop = new Set(['sessions', 'install', 'bin', 'npm', 'git', 'tmp', 'models-store.json', 'auth.json', 'mcp-auth.json']);
// Among those, the ones that go when you include sign-ins: model providers' and connectors' (MCP servers).
const authFiles = new Set(['auth.json', 'mcp-auth.json']);
const skipAnywhere = name => name === 'node_modules' || name === '.git' || /cache/i.test(name) || /\.(?:lock|log)$/.test(name);
const fileLimit = 5 * 1024 * 1024, totalLimit = 25 * 1024 * 1024, countLimit = 5000;
// Package sources that name a folder on this computer: the server has no such folder.
const localSource = source => /^(?:\/|~|\.\.?\/|[A-Za-z]:[\\/])/.test(source);

async function walk(root, dir, out) {
  for (const entry of await readdir(join(root, dir), { withFileTypes: true }).catch(() => [])) {
    if (skipAnywhere(entry.name)) continue;
    const rel = dir ? dir + '/' + entry.name : entry.name;
    if (entry.isDirectory()) await walk(root, rel, out);
    else if (entry.isFile()) out.push(rel);
    if (out.length > countLimit) throw Error('Pi’s folder has more than ' + countLimit + ' files to copy; that is more than a setup should be.');
  }
  return out;
}

const editJson = (file, edit) => ({ ...file, data: gzipSync(JSON.stringify(edit(JSON.parse(gunzipSync(Buffer.from(file.data, 'base64')).toString('utf8'))), null, 2) + '\n').toString('base64') });
const serversOf = config => config?.mcpServers && typeof config.mcpServers === 'object' ? Object.entries(config.mcpServers).filter(([, server]) => server && typeof server === 'object') : [];
// Connectors keep keys in their headers, environment and OAuth secret. Values that only name where the key is
// (${VARIABLE}, or a !command) are no secret and stay.
const isReference = value => typeof value === 'string' && (/^!/.test(value) || /^(?:Bearer )?\$\{\w+\}$/.test(value));
function withoutKeys(config) {
  for (const [, server] of serversOf(config)) {
    for (const field of ['headers', 'env']) {
      if (!server[field] || typeof server[field] !== 'object') continue;
      server[field] = Object.fromEntries(Object.entries(server[field]).filter(([, value]) => isReference(value)));
      if (!Object.keys(server[field]).length) delete server[field];
    }
    if (server.oauth?.clientSecret && !isReference(server.oauth.clientSecret)) delete server.oauth.clientSecret;
  }
  return config;
}
// On the side receiving it: a connector that came without its keys keeps the ones this machine has for it.
async function keepKeys(root, file) {
  const text = await readFile(join(root, 'mcp.json'), 'utf8').catch(() => 'null');
  let mine;
  try { mine = Object.fromEntries(serversOf(JSON.parse(text))); } catch { return file; }
  return editJson(file, config => {
    for (const [name, server] of serversOf(config)) {
      const own = mine[name];
      if (!own || own.url !== server.url || own.command !== server.command) continue;
      for (const field of ['headers', 'env']) if (own[field]) server[field] = { ...own[field], ...server[field] };
      if (own.oauth?.clientSecret && server.oauth && !server.oauth.clientSecret) server.oauth.clientSecret = own.oauth.clientSecret;
    }
    return config;
  });
}

// Reads this machine's setup, to send to the other side. Resolves { files: [{ path, exec, data }], left: [package sources left out] }.
async function gather({ includeAuth = false } = {}) {
  const root = agentDir();
  const paths = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (skipTop.has(entry.name) && !(includeAuth && authFiles.has(entry.name))) continue;
    if (skipAnywhere(entry.name)) continue;
    if (entry.isDirectory()) await walk(root, entry.name, paths);
    else if (entry.isFile()) paths.push(entry.name);
  }
  let total = 0;
  for (const rel of paths) {
    const { size } = await stat(join(root, ...rel.split('/')));
    if (size > fileLimit) throw Error(rel + ' in Pi’s folder is over 5 MB; Texture does not copy files that big.');
    total += size;
  }
  if (total > totalLimit) throw Error('Pi’s setup is over 25 MB without its packages; that is more than Texture copies at once.');
  const files = (await sync.readBatch(root, paths.filter(p => p !== 'settings.json')))
    .flatMap(file => {
      if (file.path !== 'mcp.json' || includeAuth) return [file];
      try { return [editJson(file, withoutKeys)]; } catch { return []; } // not readable, so its keys can't be left out: it stays
    });
  // Settings: local-folder packages and this machine's session folder do not apply on the other side.
  const left = [];
  const settingsText = await readFile(join(root, 'settings.json'), 'utf8').catch(() => null);
  if (settingsText != null) {
    const settings = JSON.parse(settingsText);
    if (Array.isArray(settings.packages)) {
      settings.packages = settings.packages.filter(pkg => {
        const source = typeof pkg === 'string' ? pkg : pkg?.source;
        if (typeof source === 'string' && localSource(source)) { left.push(source); return false; }
        return true;
      });
    }
    delete settings.sessionDir;
    files.push({ path: 'settings.json', exec: false, data: gzipSync(JSON.stringify(settings, null, 2) + '\n').toString('base64') });
  }
  return { files, left };
}

// The incoming settings, keeping this machine's own session folder and local-folder packages, which the other side
// left out (see gather): copying a setup over doesn't take away what only this machine has.
async function keepLocal(root, file) {
  const mine = JSON.parse(await readFile(join(root, 'settings.json'), 'utf8').catch(() => 'null'));
  if (!mine || typeof mine !== 'object') return file;
  const settings = JSON.parse(gunzipSync(Buffer.from(file.data, 'base64')).toString('utf8'));
  if (typeof mine.sessionDir === 'string') settings.sessionDir = mine.sessionDir;
  const sourceOf = pkg => typeof pkg === 'string' ? pkg : pkg?.source;
  const local = (Array.isArray(mine.packages) ? mine.packages : []).filter(pkg => typeof sourceOf(pkg) === 'string' && localSource(sourceOf(pkg)));
  if (local.length) {
    const listed = new Set((Array.isArray(settings.packages) ? settings.packages : []).map(sourceOf));
    settings.packages = [...(Array.isArray(settings.packages) ? settings.packages : []), ...local.filter(pkg => !listed.has(sourceOf(pkg)))];
  }
  return { ...file, data: gzipSync(JSON.stringify(settings, null, 2) + '\n').toString('base64') };
}

// On the side receiving it: writes the setup into Pi's folder, keeping what it replaces in backup. Folders that came
// along (extensions, skills, …) end up as they are on the other side: files here that it does not have are removed
// (into the backup too). Then installs the packages the settings list. Resolves { copied, removed, output }.
async function apply({ files }, backup) {
  if (!Array.isArray(files) || !files.length) throw Error('Nothing to copy');
  const root = agentDir();
  await mkdir(root, { recursive: true });
  files = await Promise.all(files.map(file => file?.path === 'settings.json' ? keepLocal(root, file) : file?.path === 'mcp.json' ? keepKeys(root, file) : file));
  const incoming = new Set(files.map(f => f.path));
  if (![...incoming].every(sync.safeRel) || [...incoming].some(p => skipTop.has(p.split('/')[0]) && !authFiles.has(p))) throw Error('Invalid setup');
  const folders = new Set(files.map(f => f.path.split('/')).filter(parts => parts.length > 1).map(parts => parts[0]));
  const stale = [];
  for (const folder of folders) for (const rel of await walk(root, folder, [])) if (!incoming.has(rel)) stale.push(rel);
  await sync.applyBatch(root, backup, { files, remove: stale });
  for (const name of [...authFiles, 'mcp.json']) if (incoming.has(name)) await chmod(join(root, name), 0o600).catch(() => {});
  const output = await new Promise(resolve => execFile(process.env.TEXTURE_PI || 'pi', ['update', '--extensions'],
    { cwd: homedir(), timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, shell: process.platform === 'win32' },
    (error, stdout, stderr) => resolve({ ok: !error, text: (stdout + stderr).replace(/\x1b\[[0-9;]*m/g, '').trim().slice(-1500) })));
  return { copied: files.length, removed: stale.length, output };
}

module.exports = { gather, apply, agentDir };
