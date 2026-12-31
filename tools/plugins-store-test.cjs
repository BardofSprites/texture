// Tests for plugins-store.cjs: manifest validation, path traversal protection, error isolation, and platform filtering.
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createPluginStore, inside, normalizeManifest, parseGitHubSource } = require('../plugins-store.cjs');

(async () => {
  // Path containment check prevents traversal.
  assert.ok(inside('/tmp/plug', 'index.js'));
  assert.ok(inside('/tmp/plug', 'sub/ui.css'));
  assert.equal(inside('/tmp/plug', '../secret.js'), null);
  assert.equal(inside('/tmp/plug', '/etc/passwd'), null);
  assert.equal(inside('/tmp/plug', 'a/../../etc/passwd'), null);

  // Missing plugins directory returns empty cleanly.
  const emptyDir = mkdtempSync(join(tmpdir(), 'texture-plugins-empty-'));
  try {
    const store = createPluginStore({ dataDir: emptyDir });
    const res = await store.list();
    assert.deepEqual(res.plugins, []);
    assert.deepEqual(res.errors, []);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }

  // Valid, web-only, traversal, and broken plugins in one directory.
  const dataDir = mkdtempSync(join(tmpdir(), 'texture-plugins-'));
  try {
    const root = join(dataDir, 'plugins');
    mkdirSync(join(root, 'scratchpad'), { recursive: true });
    writeFileSync(join(root, 'scratchpad', 'manifest.json'), JSON.stringify({
      id: 'scratchpad',
      name: 'Scratchpad',
      version: '1.0.0',
      main: 'index.js',
      style: 'style.css',
      buffers: [{
        id: 'pad',
        title: 'Scratchpad',
        placement: 'side',
        aliases: ['pad'],
        methods: { get_notes: { description: 'List notes', input: {} } },
      }],
    }));
    writeFileSync(join(root, 'scratchpad', 'index.js'), 'document.getElementById("root").textContent = "hi";');
    writeFileSync(join(root, 'scratchpad', 'style.css'), '#root { padding: 8px; }');

    mkdirSync(join(root, 'desktop-only'), { recursive: true });
    writeFileSync(join(root, 'desktop-only', 'manifest.json'), JSON.stringify({
      id: 'desktop-only',
      name: 'Desktop Only',
      main: 'index.js',
      platforms: ['desktop'],
    }));
    writeFileSync(join(root, 'desktop-only', 'index.js'), '');

    mkdirSync(join(root, 'evil'), { recursive: true });
    writeFileSync(join(root, 'evil', 'manifest.json'), JSON.stringify({
      id: 'evil',
      name: 'Evil',
      main: '../../etc/passwd',
    }));

    mkdirSync(join(root, 'broken-json'), { recursive: true });
    writeFileSync(join(root, 'broken-json', 'manifest.json'), '{not json');

    const store = createPluginStore({ dataDir });

    const desktop = await store.list({ platform: 'desktop' });
    assert.deepEqual(desktop.plugins.map(p => p.id), ['desktop-only', 'scratchpad']);
    assert.equal(desktop.plugins[1].sandbox, true);
    assert.deepEqual(desktop.plugins[1].buffers[0].aliases, ['pad']);
    assert.ok(desktop.plugins[1].buffers[0].methods.get_notes);
    assert.ok(desktop.plugins[1].css.includes('padding: 8px'));
    assert.equal(desktop.errors.length, 2);
    assert.ok(desktop.errors.some(e => e.folder === 'evil' && /Invalid main path/.test(e.message)));
    assert.ok(desktop.errors.some(e => e.folder === 'broken-json'));

    const web = await store.list({ platform: 'web' });
    assert.deepEqual(web.plugins.map(p => p.id), ['scratchpad']);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }

  // normalizeManifest defaults sandbox to true and capabilities to [].
  const m = normalizeManifest({ name: 'Demo', main: 'index.js' }, 'demo-folder');
  assert.equal(m.id, 'demo-folder');
  assert.equal(m.sandbox, true);
  assert.deepEqual(m.capabilities, []);

  // normalizeManifest validates, trims, and deduplicates capabilities.
  const capManifest = normalizeManifest({
    name: 'Browser Demo',
    main: 'index.js',
    capabilities: [' browser-view ', 'browser-view', '', 42, 'bad cap!'],
  }, 'browser-demo');
  assert.deepEqual(capManifest.capabilities, ['browser-view']);

  // parseGitHubSource supports repo URLs, branch/subdir URLs, and SSH URLs.
  assert.deepEqual(parseGitHubSource('https://github.com/BardofSprites/texture-plugins'), {
    repoUrl: 'https://github.com/BardofSprites/texture-plugins.git', ref: null, subdir: '',
  });
  assert.deepEqual(parseGitHubSource('https://github.com/BardofSprites/texture-plugins/tree/main/plugins/browser'), {
    repoUrl: 'https://github.com/BardofSprites/texture-plugins.git', ref: 'main', subdir: 'plugins/browser',
  });
  assert.deepEqual(parseGitHubSource('git@github.com:BardofSprites/texture-plugins.git'), {
    repoUrl: 'git@github.com:BardofSprites/texture-plugins.git', ref: null, subdir: '',
  });
  assert.equal(parseGitHubSource('~/Repositories/texture-plugins/plugins/browser'), null);

  console.log('plugins-store-test: all assertions passed');
})();
