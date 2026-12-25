// Lists and toggles the user's Pi resources with Pi's own package manager, the same way `pi config` does.
// Run as Node (ELECTRON_RUN_AS_NODE): packages.mjs <pi package dir> list
//   | toggle <json {type, path, enabled} or a list of them, saved together> | readme <json {source}>
//   | defaults <json {provider, modelId, thinkingLevel}> | chat-settings <json {cwd, changes}>
import { pathToFileURL } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { readFile, readdir } from 'node:fs/promises';

const [piDir, command, input] = process.argv.slice(2);
const { DefaultPackageManager, ProjectTrustStore, SettingsManager } = await import(pathToFileURL(join(piDir, 'dist', 'index.js')).href);
const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
const cwd = homedir();
const types = ['extensions', 'skills', 'prompts'];

// Only personal (user) settings: project settings need project trust, which Texture leaves to Pi.
const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
// Resolving packages takes a moment; saving settings and reading a README do not need it.
const resolved = ['defaults', 'chat-settings', 'readme'].includes(command) ? null : await manager.resolve(async () => 'skip');
const user = resource => resource.metadata.scope === 'user';

// An installed package's own package.json: its name, version, description and links, when it has one.
async function manifest(dir) {
  if (!dir) return {};
  try {
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    const text = value => typeof value === 'string' ? value.slice(0, 2000) : undefined;
    const repository = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
    return { name: text(pkg.name), version: text(pkg.version), description: text(pkg.description), homepage: text(pkg.homepage), repository: text(repository), license: text(pkg.license) };
  } catch { return {}; }
}

async function list() {
  const packages = manager.listConfiguredPackages().filter(pkg => pkg.scope === 'user');
  return {
    agentDir,
    packages: await Promise.all(packages.map(async ({ source, filtered, installedPath }) => {
      const { version, description } = await manifest(installedPath);
      return { source, filtered, installedPath, version, description };
    })),
    resources: Object.fromEntries(types.map(type => [type, resolved[type].filter(user).map(({ path, enabled, metadata }) => ({
      path, enabled, origin: metadata.origin, source: metadata.source, baseDir: metadata.baseDir,
    }))])),
    failures: (resolved.installFailures ?? []).filter(user).map(({ source, message }) => ({ source, message })),
  };
}

// Writes a +pattern or -pattern for one resource, replacing any earlier one for it.
function setPattern(current, pattern, enabled) {
  const updated = (current ?? []).filter(entry => (/^[!+-]/.test(entry) ? entry.slice(1) : entry) !== pattern);
  updated.push((enabled ? '+' : '-') + pattern);
  return updated;
}

function setEnabled({ type, path, enabled } = {}) {
  if (!types.includes(type) || typeof enabled !== 'boolean') throw Error('Invalid resource');
  const item = resolved[type].find(resource => resource.path === path && user(resource));
  if (!item) throw Error('Resource not found: ' + path);
  const settings = settingsManager.getGlobalSettings();
  if (item.metadata.origin === 'top-level') {
    const pattern = item.metadata.source === 'builtin' ? item.path : relative(item.metadata.baseDir ?? agentDir, item.path);
    const updated = setPattern(settings[type], pattern, enabled);
    ({ extensions: () => settingsManager.setExtensionPaths(updated), skills: () => settingsManager.setSkillPaths(updated), prompts: () => settingsManager.setPromptTemplatePaths(updated) })[type]();
  } else {
    const packages = [...(settings.packages ?? [])];
    const index = packages.findIndex(pkg => (typeof pkg === 'string' ? pkg : pkg.source) === item.metadata.source);
    if (index < 0) throw Error('Package not found: ' + item.metadata.source);
    const pkg = typeof packages[index] === 'string' ? { source: packages[index] } : { ...packages[index] };
    pkg[type] = setPattern(pkg[type], relative(item.metadata.baseDir ?? dirname(item.path), item.path), enabled);
    packages[index] = pkg;
    settingsManager.setPackages(packages);
  }
}

// Each change updates the settings in memory; they are written once, together, so a save is all or nothing.
async function toggle(changes) {
  changes = Array.isArray(changes) ? changes : [changes];
  if (!changes.length || changes.length > 1000) throw Error('Invalid changes');
  for (const change of changes) setEnabled(change);
  await settingsManager.flush();
  const errors = settingsManager.drainErrors();
  if (errors.length) throw errors[0].error;
  return { ok: true };
}

// An installed package's README and manifest, found by its source in your settings (never by a path you pass).
async function readme({ source } = {}) {
  const pkg = manager.listConfiguredPackages().find(entry => entry.scope === 'user' && entry.source === source);
  if (!pkg) throw Error('Package not found: ' + source);
  const info = await manifest(pkg.installedPath);
  let text = '';
  if (pkg.installedPath) {
    const names = await readdir(pkg.installedPath).catch(() => []);
    const name = names.find(n => /^readme\.(md|markdown)$/i.test(n)) ?? names.find(n => /^readme(\.txt)?$/i.test(n));
    if (name) text = (await readFile(join(pkg.installedPath, name), 'utf8').catch(() => '')).slice(0, 1_000_000);
  }
  return { ...info, readme: text, found: !!pkg.installedPath };
}

// The model and thinking level new sessions start with, as Pi's own /model and /thinking pickers save them. A model
// picked while settings limit the models to a list (enabledModels) is added to that list, as Pi does.
async function defaults({ provider, modelId, thinkingLevel }) {
  const text = value => typeof value === 'string' && value.length > 0 && value.length <= 300;
  if (provider !== undefined || modelId !== undefined) {
    if (!text(provider) || !text(modelId)) throw Error('Invalid model');
    settingsManager.setDefaultModelAndProvider(provider, modelId);
    const enabled = settingsManager.getEnabledModels();
    const reference = provider + '/' + modelId;
    if (enabled?.length && !enabled.some(pattern => pattern.toLowerCase() === reference.toLowerCase())) settingsManager.setEnabledModels([...enabled, reference]);
  }
  if (thinkingLevel !== undefined) {
    if (!['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(thinkingLevel)) throw Error('Invalid thinking level');
    settingsManager.setDefaultThinkingLevel(thinkingLevel);
  }
  await settingsManager.flush();
  const errors = settingsManager.drainErrors();
  if (errors.length) throw errors[0].error;
  return { ok: true };
}

// Pi's settings that Texture's Settings shows under Chats, as Pi understands what is in your settings file (a value it
// doesn't know counts as its default). A setting this Pi doesn't have is left out. inProject: those the project in cwd sets
// for itself, when you trust it; Pi reads cacheWarming from your own settings only. usual: Pi's defaults, which differ by version.
async function chatSettings({ cwd: project, changes = {} } = {}) {
  const warming = typeof settingsManager.setCacheWarmingMode === 'function';
  const { compaction, cacheWarming } = changes;
  if (compaction !== undefined && typeof compaction !== 'boolean') throw Error('Invalid setting');
  if (cacheWarming !== undefined && !(warming && ['off', 'streaming', 'idle'].includes(cacheWarming))) throw Error('Invalid setting');
  if (compaction !== undefined) settingsManager.setCompactionEnabled(compaction);
  if (cacheWarming !== undefined) settingsManager.setCacheWarmingMode(cacheWarming);
  await settingsManager.flush();
  const errors = settingsManager.drainErrors(); // a settings file Pi can't read, too
  if (errors.length) throw errors[0].error;
  const read = manager => ({ compaction: !!manager.getCompactionEnabled(), ...(warming ? { cacheWarming: manager.getCacheWarmingMode() } : {}) });
  return { ...read(settingsManager), usual: read(SettingsManager.inMemory()), inProject: inProject(project) };
}
function inProject(project) {
  if (!project || project === cwd) return []; // your home folder's .pi/settings.json is no project of its own
  try {
    if (!(new ProjectTrustStore(agentDir).get(project) ?? settingsManager.getDefaultProjectTrust() === 'always')) return [];
    const own = SettingsManager.create(project, agentDir, { projectTrusted: true }).getProjectSettings();
    return own.compaction?.enabled === undefined ? [] : ['compaction'];
  } catch { return []; }
}

try {
  const result = command === 'list' ? await list() : command === 'toggle' ? await toggle(JSON.parse(input))
    : command === 'readme' ? await readme(JSON.parse(input))
    : command === 'defaults' ? await defaults(JSON.parse(input))
    : command === 'chat-settings' ? await chatSettings(JSON.parse(input)) : null;
  if (!result) throw Error('Unknown command');
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error.message }));
}
