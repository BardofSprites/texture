// Reads external plugin folders from <dataDir>/plugins/<id>/ for Texture's plugin loader (Phase 2, Step 4).
// Validates manifests and keeps every resolved file strictly inside its own plugin folder (no path traversal).
const { join, resolve, sep, basename } = require('node:path');
const { homedir, tmpdir } = require('node:os');
const { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, lstat, unlink } = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const runFile = promisify(execFile);

function parseGitHubSource(raw) {
  const text = raw.trim().replace(/\/+$/, '');
  const https = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+))?)?$/i.exec(text);
  if (https) {
    return {
      repoUrl: `https://github.com/${https[1]}/${https[2]}.git`,
      ref: https[3] || null,
      subdir: https[4] || '',
    };
  }
  const ssh = /^git@github\.com:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/i.exec(text);
  if (ssh) {
    return {
      repoUrl: `git@github.com:${ssh[1]}/${ssh[2]}.git`,
      ref: null,
      subdir: '',
    };
  }
  return null;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const CAPABILITY_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const MAIN_LIMIT = 2 * 1024 * 1024;
const STYLE_LIMIT = 512 * 1024;
const VALID_PLATFORMS = new Set(['desktop', 'web']);

function inside(dir, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.startsWith('/') || rel.startsWith('\\')) return null;
  const root = resolve(dir);
  const full = resolve(root, rel);
  return full.startsWith(root + sep) ? full : null;
}

async function readCapped(path, limit) {
  const info = await stat(path);
  if (!info.isFile()) throw Error('Not a regular file');
  if (info.size > limit) throw Error(`File exceeds ${Math.round(limit / 1024)} KB limit`);
  return readFile(path, 'utf8');
}

function normalizeManifest(raw, folderName) {
  if (!raw || typeof raw !== 'object') throw Error('manifest.json must be a JSON object');
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : folderName;
  if (!ID_PATTERN.test(id)) throw Error(`Invalid plugin id "${id}"`);
  if (typeof raw.name !== 'string' || !raw.name.trim()) throw Error('manifest.json requires a non-empty "name"');
  if (typeof raw.main !== 'string' || !raw.main.trim()) throw Error('manifest.json requires a "main" script path');
  const platforms = Array.isArray(raw.platforms)
    ? raw.platforms.filter(p => typeof p === 'string' && VALID_PLATFORMS.has(p))
    : ['desktop', 'web'];
  const capabilities = Array.isArray(raw.capabilities)
    ? [...new Set(raw.capabilities.filter(c => typeof c === 'string' && CAPABILITY_PATTERN.test(c.trim())).map(c => c.trim()))]
    : [];
  return {
    id,
    name: raw.name.trim().slice(0, 80),
    version: typeof raw.version === 'string' ? raw.version.trim().slice(0, 40) : '0.0.0',
    description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 200) : '',
    main: raw.main.trim(),
    style: typeof raw.style === 'string' && raw.style.trim() ? raw.style.trim() : null,
    platforms: platforms.length ? platforms : ['desktop', 'web'],
    capabilities,
    // Sandboxed iframe + postMessage bridge is the default for safety and strict CSP compatibility.
    sandbox: raw.sandbox !== false,
    buffers: Array.isArray(raw.buffers) ? raw.buffers : [],
    actions: Array.isArray(raw.actions) ? raw.actions : [],
  };
}

function createPluginStore({ dataDir }) {
  const dir = join(dataDir, 'plugins');

  async function list({ platform = null } = {}) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return { dir, plugins: [], errors: [] };
    }
    const plugins = [];
    const errors = [];
    const seen = new Set();

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const folder = join(dir, entry.name);
      if (!entry.isDirectory()) {
        if (!entry.isSymbolicLink()) continue;
        const targetInfo = await stat(folder).catch(() => null);
        if (!targetInfo?.isDirectory()) continue;
      }
      try {
        const manifestText = await readCapped(join(folder, 'manifest.json'), 128 * 1024);
        const manifest = normalizeManifest(JSON.parse(manifestText), entry.name);
        if (seen.has(manifest.id)) throw Error(`Duplicate plugin id "${manifest.id}"`);
        if (platform && !manifest.platforms.includes(platform)) continue;

        const mainPath = inside(folder, manifest.main);
        if (!mainPath) throw Error(`Invalid main path "${manifest.main}"`);
        const code = await readCapped(mainPath, MAIN_LIMIT);

        let css = '';
        if (manifest.style) {
          const stylePath = inside(folder, manifest.style);
          if (!stylePath) throw Error(`Invalid style path "${manifest.style}"`);
          css = await readCapped(stylePath, STYLE_LIMIT);
        }

        seen.add(manifest.id);
        plugins.push({ ...manifest, folder, code, css });
      } catch (err) {
        errors.push({ folder: entry.name, message: err.message ?? String(err) });
      }
    }

    plugins.sort((a, b) => a.name.localeCompare(b.name));
    return { dir, plugins, errors };
  }

  async function installFromDir(target, { copy = false, fallbackName = null } = {}) {
    const info = await stat(target).catch(() => null);
    if (!info?.isDirectory()) throw Error(`Folder not found: ${target}`);
    const manifestText = await readCapped(join(target, 'manifest.json'), 128 * 1024);
    const manifest = normalizeManifest(JSON.parse(manifestText), fallbackName || basename(target));
    const mainPath = inside(target, manifest.main);
    if (!mainPath) throw Error(`Invalid main path "${manifest.main}"`);
    await stat(mainPath);
    if (manifest.style) {
      const stylePath = inside(target, manifest.style);
      if (!stylePath) throw Error(`Invalid style path "${manifest.style}"`);
      await stat(stylePath);
    }
    await mkdir(dir, { recursive: true });
    const dest = join(dir, manifest.id);
    const existing = await lstat(dest).catch(() => null);
    if (existing) throw Error(`Plugin "${manifest.id}" is already installed.`);
    if (copy) await cp(target, dest, { recursive: true, filter: p => !p.split(sep).includes('.git') });
    else await symlink(target, dest, 'dir');
    return { id: manifest.id, name: manifest.name, version: manifest.version, path: dest, target };
  }

  async function install(sourcePath) {
    if (typeof sourcePath !== 'string' || !sourcePath.trim()) throw Error('Enter a GitHub URL or choose a plugin folder.');
    const gh = parseGitHubSource(sourcePath);
    if (gh) {
      const temp = await mkdtemp(join(tmpdir(), 'texture-plugin-'));
      try {
        const args = ['clone', '--depth', '1'];
        if (gh.ref) args.push('--branch', gh.ref);
        args.push(gh.repoUrl, temp);
        await runFile('git', args, { timeout: 60_000 });
        const target = gh.subdir ? inside(temp, gh.subdir) : temp;
        if (!target) throw Error(`Invalid subdirectory "${gh.subdir}"`);
        return await installFromDir(target, { copy: true, fallbackName: gh.subdir ? basename(gh.subdir) : basename(gh.repoUrl, '.git') });
      } finally {
        await rm(temp, { recursive: true, force: true }).catch(() => {});
      }
    }
    const raw = sourcePath.trim().replace(/^~(?=\/|$)/, homedir());
    return installFromDir(resolve(raw), { copy: false });
  }

  async function remove(id) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw Error(`Invalid plugin id "${id}"`);
    const dest = join(dir, id);
    const existing = await lstat(dest).catch(() => null);
    if (!existing) throw Error(`Plugin "${id}" is not installed.`);
    if (existing.isSymbolicLink()) await unlink(dest);
    else await rm(dest, { recursive: true, force: true });
    return { id, removed: true };
  }

  return { dir, list, install, remove };
}

module.exports = { createPluginStore, normalizeManifest, inside, parseGitHubSource };
