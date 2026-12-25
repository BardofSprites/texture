// Entries of the official MCP Registry, as the connectors Texture's catalog can add. Anyone can publish there, so
// only what is understood is used: a hosted server (streamable HTTP), or an npm or PyPI package run with npx or uvx.
// The rest (Docker images, bundles, entries that need arguments worked out) is left out. So is any with a setting Pi
// would act on: in mcp.json a value starting with ! runs as a command, and $NAME is filled in from the environment.
//   { id, name, title, description, publisher, site, repo, folder, kind: 'http', url, headers, fields }
//   { …, kind: 'stdio', command, args, env, fields }
// fields: what to ask for: { kind: 'header'|'env'|'variable'|'argument', name, label, required, secret, value? }, where
// value is a template with {value} in it, and an argument's {field:N} in args is where its answer goes.
const text = (value, limit = 300) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '';
const list = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
const webURL = value => typeof value === 'string' && /^https?:\/\//i.test(value) && URL.canParse(value) ? value : null;

// com.notion/mcp was published by the owner of notion.com, and io.github.name/… by that GitHub user: the registry checks.
function publisherOf(id) {
  const space = id.split('/')[0].split('.');
  if (space[0] === 'io' && space[1] === 'github' && space[2]) return { publisher: space.slice(2).join('.') + ' on GitHub', domain: null };
  const domain = space.reverse().join('.');
  return { publisher: domain, domain };
}
const inert = value => !/^\s*!|\$/.test(String(value));
const field = (kind, name, from, extra = {}) => ({ kind, name, label: text(from.description, 140) || name, required: !!from.isRequired, secret: !!from.isSecret, ...extra });

// A value with one {variable} is asked for; one without is used as it is; anything cleverer is not taken (undefined).
function fromTemplate(kind, entry) {
  if (typeof entry.value !== 'string') return { ask: field(kind, entry.name, entry) };
  if (!inert(entry.value)) return undefined;
  const holes = entry.value.match(/\{[^{}]+\}/g) ?? [];
  if (!holes.length) return { fixed: entry.value };
  if (holes.length > 1) return undefined;
  const about = entry.variables?.[holes[0].slice(1, -1)] ?? {};
  return { ask: { ...field(kind, entry.name, { ...entry, ...about, isRequired: entry.isRequired || about.isRequired, isSecret: entry.isSecret || about.isSecret }), value: entry.value.replace(holes[0], '{value}') } };
}

function hosted(remote) {
  const url = webURL(remote.url?.replace?.(/\{(\w+)\}/g, 'x')) && remote.url;
  if (remote.type !== 'streamable-http' || !url || !/^https:/i.test(url) || !inert(url)) return null;
  const fields = [], headers = {};
  for (const [, name] of url.matchAll(/\{(\w+)\}/g)) {
    if (!fields.some(f => f.name === name)) fields.push(field('variable', name, { ...remote.variables?.[name], isRequired: true }));
  }
  if (/\{/.test(new URL(url.replace(/\{(\w+)\}/g, 'x')).href)) return null;
  for (const header of list(remote.headers)) {
    if (!/^[\w-]{1,100}$/.test(header.name ?? '')) return null;
    const got = fromTemplate('header', header);
    if (!got) return null;
    if (got.fixed !== undefined) headers[header.name] = got.fixed;
    else fields.push(got.ask);
  }
  return { kind: 'http', url, headers, fields };
}

function packaged(pkg) {
  const npm = pkg.registryType === 'npm';
  if (!(npm || pkg.registryType === 'pypi') || pkg.transport?.type !== 'stdio') return null;
  if (!(npm ? /^(?:@[\w.-]+\/)?\w[\w.-]*$/ : /^\w[\w.-]*$/).test(pkg.identifier ?? '')) return null;
  if (pkg.registryBaseUrl && !/^https:\/\/(?:registry\.npmjs\.org|pypi\.org|files\.pythonhosted\.org)\/?$/.test(pkg.registryBaseUrl)) return null;
  if (list(pkg.runtimeArguments).some(arg => !['-y', '--yes'].includes(arg.value ?? arg.name))) return null;
  const version = /^\d[\w.+-]*$/.test(pkg.version ?? '') ? '@' + pkg.version : '';
  const args = [...(npm ? ['-y'] : []), pkg.identifier + version], fields = [], env = {};
  for (const arg of list(pkg.packageArguments)) {
    const value = arg.value ?? (arg.isRequired ? arg.default : undefined), flag = arg.type === 'named' ? arg.name : null;
    if (value === undefined && !arg.isRequired) continue; // left at what the program does without it
    if (arg.type !== 'positional' && !flag) return null;
    if (/\{[^{}]+\}/.test(String(value ?? '')) || !inert(value ?? '') || !inert(flag ?? '')) return null;
    if (flag && arg.format === 'boolean') { if (String(value) !== 'false') args.push(flag); continue; }
    if (flag) args.push(flag);
    if (value !== undefined) args.push(String(value));
    else { args.push('{field:' + fields.length + '}'); fields.push(field('argument', arg.name ?? arg.valueHint ?? 'value', arg)); }
  }
  for (const variable of list(pkg.environmentVariables)) {
    if (!/^[A-Za-z_]\w{0,100}$/.test(variable.name ?? '')) return null;
    const got = fromTemplate('env', variable);
    if (!got) return null;
    if (got.fixed !== undefined) env[variable.name] = got.fixed;
    else if (got.ask.required || got.ask.secret) fields.push(got.ask); // other settings keep their defaults
  }
  return { kind: 'stdio', command: npm ? 'npx' : 'uvx', args, env, fields };
}

// A GitHub repository as owner/name, and the folder in it: where the README is.
function repoOf(repository) {
  const [, owner, name] = /^(?:git\+)?https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?(?:[#?].*)?$/.exec(repository?.url ?? '') ?? [];
  if (!owner) return {};
  const folder = typeof repository.subfolder === 'string' ? repository.subfolder.replace(/^\.?\/+|\/+$/g, '') : '';
  return { repo: owner + '/' + name, ...(isFolder(folder) ? { folder } : {}) };
}
const isRepo = repo => typeof repo === 'string' && /^[\w-][\w.-]{0,100}\/[\w.-]{1,100}$/.test(repo) && !/\/\.{1,2}$/.test(repo);
const isFolder = folder => typeof folder === 'string' && /^[\w.@-]+(?:\/[\w.@-]+)*$/.test(folder) && folder.length < 200 && !folder.split('/').some(part => /^\.+$/.test(part));

function item({ server, _meta } = {}) {
  if (typeof server?.name !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(server.name)) return null;
  const status = _meta?.['io.modelcontextprotocol.registry/official']?.status;
  if (status && status !== 'active') return null;
  const how = list(server.remotes).map(hosted).find(Boolean) ?? list(server.packages).map(packaged).find(Boolean);
  if (!how) return null;
  const { publisher, domain } = publisherOf(server.name), last = server.name.split('/')[1];
  // Many are called just "mcp": those go by their publisher.
  const labels = domain?.split('.') ?? [], brand = labels.at(/^(?:co|com|org|net|ac|gov)$/.test(labels.at(-2)) ? -3 : -2);
  const short = last.replace(/^(?:mcp-server|server|mcp)-|-(?:mcp-server|mcp|server)$/g, '');
  const name = (/^(?:mcp|server|mcp-server|)$/.test(short) ? brand ?? short : short).replace(/[^\w-]+/g, '-').slice(0, 60) || 'connector';
  return { id: server.name, name, title: text(server.title, 80) || name, description: text(server.description), publisher, domain, site: webURL(server.websiteUrl) ?? webURL(server.repository?.url), ...repoOf(server.repository), ...how };
}

// One page's entries for these search words (none: all of them), best first: the service's own, then hosted ones, then programs.
function items(page, words) {
  const rank = it => (words.length && it.domain?.split('.').at(-2) === words.join('') ? 0 : it.title.toLowerCase() === words.join(' ') ? 1 : it.kind === 'http' ? 2 : 3);
  const seen = new Set(); // some are published twice, under two names
  return list(page?.servers).map(entry => { try { return item(entry); } catch { return null; } }).filter(Boolean)
    .filter(it => words.every(word => (it.id + ' ' + it.title + ' ' + it.description).toLowerCase().includes(word)))
    .filter(it => { const at = it.url ?? it.args.join(' '); return !seen.has(at) && seen.add(at); })
    .map((it, at) => ({ it, at })).sort((a, b) => rank(a.it) - rank(b.it) || a.at - b.at).map(({ it }) => it);
}
module.exports = { items, isRepo, isFolder };
