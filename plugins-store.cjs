// Reads external plugin folders from <dataDir>/plugins/<id>/ for Texture's plugin loader (Phase 2, Step 4).
// Validates manifests and keeps every resolved file strictly inside its own plugin folder (no path traversal).
const { join, resolve, sep } = require('node:path');
const { readdir, readFile, stat } = require('node:fs/promises');

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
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
  return {
    id,
    name: raw.name.trim().slice(0, 80),
    version: typeof raw.version === 'string' ? raw.version.trim().slice(0, 40) : '0.0.0',
    description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 200) : '',
    main: raw.main.trim(),
    style: typeof raw.style === 'string' && raw.style.trim() ? raw.style.trim() : null,
    platforms: platforms.length ? platforms : ['desktop', 'web'],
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
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const folder = join(dir, entry.name);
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

  return { dir, list };
}

module.exports = { createPluginStore, normalizeManifest, inside };
