// Tests for plugins.js: buffer lifecycle, Rex-style open() routing, overrides, structured methods, actions, events, error isolation, and promptPicker bridge.
const assert = require('node:assert/strict');
const { create, extensionOf } = require('../plugins.js');

(async () => {
  const errors = [];
  const events = [];
  const mounted = [];
  const unmounted = [];
  const fallbackCalls = [];
  const chatSent = [];

  const host = create({
    onError: (err, context) => errors.push({ context, message: err.message }),
    mountHost: (def, info) => {
      const handle = { container: { id: def.id }, placement: info.placement };
      mounted.push({ id: def.id, placement: info.placement });
      return handle;
    },
    unmountHost: (def) => unmounted.push(def.id),
    fallbackOpen: (item, opts) => {
      fallbackCalls.push({ item, opts });
      return { fallback: true, item };
    },
    sendToChat: (item) => {
      chatSent.push(item);
      return { sent: true };
    },
  });

  // extensionOf helper
  assert.equal(extensionOf('data/cities.CSV'), 'csv');
  assert.equal(extensionOf('docs/readme.md?v=1'), 'md');
  assert.equal(extensionOf('.gitignore'), '');
  assert.equal(extensionOf('Makefile'), '');

  // Events + unsubscribe
  const offOpen = host.on('buffer:open', e => events.push(['open', e.id, e.placement]));
  const offClose = host.on('buffer:close', e => events.push(['close', e.id]));

  // Register a CSV viewer buffer with match, priority, getContext, onContext, cleanup, and a Pi-callable method.
  let csvCurrent = null;
  let csvCleaned = false;
  const unregisterCsv = host.registerBuffer({
    id: 'csv-viewer',
    title: 'CSV Viewer',
    description: 'Inspect CSV and TSV files',
    keywords: ['table', 'spreadsheet', 'data'],
    placement: 'side',
    accepts: ['file'],
    match: item => item.type === 'file' && /^(csv|tsv)$/.test(extensionOf(item.path)),
    priority: 10,
    mount: () => () => { csvCleaned = true; },
    getContext: () => csvCurrent,
    onContext: item => { csvCurrent = item; },
    methods: {
      selected_file: {
        description: 'Return metadata for the open CSV file',
        call: () => csvCurrent ? { path: csvCurrent.path, device: csvCurrent.device ?? 'local' } : null,
      },
    },
  });

  // Lower-priority generic text viewer that also matches csv.
  host.registerBuffer({
    id: 'raw-viewer',
    title: 'Raw Viewer',
    placement: 'side',
    accepts: ['file'],
    match: item => item.type === 'file' && extensionOf(item.path) === 'csv',
    priority: 1,
  });

  // Buggy matcher must not break host.open().
  host.registerBuffer({
    id: 'broken-matcher',
    title: 'Broken',
    placement: 'side',
    match: () => { throw Error('boom in match'); },
    priority: 999,
  });

  // Rex-style open() picks highest-priority matching buffer (csv-viewer).
  const csvItem = { type: 'file', path: 'data/cities.csv', device: 'laptop' };
  const opened = host.open(csvItem);
  assert.deepEqual(opened, { id: 'csv-viewer', placement: 'side', context: csvItem });
  assert.ok(errors.some(e => e.context === 'buffer.match:broken-matcher'));
  assert.deepEqual(mounted, [{ id: 'csv-viewer', placement: 'side' }]);
  assert.deepEqual(events, [['open', 'csv-viewer', 'side']]);

  // listBuffers() + callBuffer() expose structured RPC metadata and results.
  const listed = host.listBuffers({ openOnly: true });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, 'csv-viewer');
  assert.deepEqual(listed[0].context, csvItem);
  assert.equal(listed[0].methods[0].name, 'selected_file');
  assert.deepEqual(await host.callBuffer('csv-viewer', 'selected_file'), { path: 'data/cities.csv', device: 'laptop' });

  // Re-opening with a new file reuses the instance and updates context without remounting.
  const secondCsv = { type: 'file', path: 'data/big.csv' };
  host.open(secondCsv, { target: 'window' });
  assert.equal(mounted.length, 1);
  assert.equal(host.getBuffer('csv-viewer').placement, 'window');
  assert.deepEqual(host.getBuffer('csv-viewer').context, secondCsv);

  // User override forces raw-viewer over csv-viewer.
  host.setOpenOverride('.csv', 'raw-viewer');
  assert.equal(host.matchBuffers(csvItem)[0].id, 'raw-viewer');
  host.clearOpenOverride('csv');
  assert.equal(host.matchBuffers(csvItem)[0].id, 'csv-viewer');

  // Unmatched item delegates cleanly to fallbackOpen().
  const pdfItem = { type: 'file', path: 'docs/report.pdf' };
  assert.deepEqual(host.open(pdfItem, { target: 'main' }), { fallback: true, item: pdfItem });
  assert.equal(fallbackCalls.length, 1);

  // Actions + actionsFor() + sendContext().
  let attached = null;
  const unregisterAction = host.registerAction({
    id: 'chat:attach',
    title: 'Attach to chat',
    description: 'Send item to active prompt',
    keywords: ['send', 'include'],
    accepts: ['file', 'selection'],
    run: item => { attached = item; host.sendContext(item); },
  });
  const forCsv = host.actionsFor(csvItem);
  assert.ok(forCsv.some(a => a.kind === 'action' && a.id === 'chat:attach'));
  assert.ok(forCsv.some(a => a.kind === 'buffer' && a.id === 'csv-viewer'));
  assert.ok(forCsv.some(a => a.kind === 'buffer' && a.id === 'raw-viewer'));
  await host.runAction('chat:attach', csvItem);
  assert.deepEqual(attached, csvItem);
  assert.deepEqual(chatSent, [csvItem]);

  // Error isolation on action run and event listener.
  host.registerAction({ id: 'bad:action', title: 'Bad', run: () => { throw Error('action failed'); } });
  assert.equal(await host.runAction('bad:action'), null);
  assert.ok(errors.some(e => e.context === 'action.run:bad:action'));

  // promptPicker integration registers buffer and action sources.
  const registeredSources = new Map();
  const fakePicker = {
    registerCommandSource: (id, fn) => {
      registeredSources.set(id, fn);
      return () => registeredSources.delete(id);
    },
  };
  const detach = host.attachPromptPicker(fakePicker);
  assert.ok(registeredSources.has('plugins:buffers'));
  assert.ok(registeredSources.has('plugins:actions'));
  assert.ok(registeredSources.get('plugins:buffers')().some(c => c.name === 'csv-viewer'));
  assert.ok(registeredSources.get('plugins:actions')().some(c => c.name === 'chat-attach'));
  assert.equal(host.runSlashCommand('csv-viewer'), true);
  assert.equal(host.runSlashCommand('chat-attach', 'hello'), true);
  assert.deepEqual(attached, { type: 'text', text: 'hello' });
  assert.equal(host.runSlashCommand('nonexistent'), false);
  detach();
  assert.equal(registeredSources.size, 0);

  // runSlashCommand routes /<buffer> and /<action> and infers resource type from accepts.
  let scheduledFolder = null;
  host.registerBuffer({
    id: 'scheduled',
    title: 'Scheduled',
    placement: 'main',
    accepts: ['folder'],
    onContext: item => { if (item?.type === 'folder') scheduledFolder = item.path; },
  });
  host.registerAction({
    id: 'scheduled:for-folder',
    title: 'Schedule check on folder',
    accepts: ['folder'],
    run: item => host.openBuffer('scheduled', { context: item }),
  });
  assert.equal(host.runSlashCommand('scheduled-for-folder', '~/code'), true);
  assert.equal(scheduledFolder, '~/code');
  scheduledFolder = null;
  assert.equal(host.runSlashCommand('scheduled', '/tmp/proj'), true);
  assert.equal(scheduledFolder, '/tmp/proj');
  assert.equal(host.runSlashCommand('does-not-exist'), false);

  // Scoped plugin lifecycle: registerPlugin / unloadPlugin / listPlugins / matcherFromManifest / buildSandboxHTML.
  let pluginEventFired = 0;
  host.registerPlugin({ id: 'demo', name: 'Demo Plugin', version: '0.2.0' }, scoped => {
    scoped.registerBuffer({ id: 'view', title: 'Demo View', placement: 'side' });
    scoped.registerAction({ id: 'ping', title: 'Ping', run: () => 'pong' });
    scoped.on('demo:evt', () => { pluginEventFired++; });
  });
  assert.ok(host.getBuffer('demo:view'));
  assert.equal(host.listPlugins().length, 1);
  host.emit('demo:evt');
  assert.equal(pluginEventFired, 1);
  host.openBuffer('demo:view');
  assert.equal(host.unloadPlugin('demo'), true);
  assert.equal(host.getBuffer('demo:view'), null);
  host.emit('demo:evt');
  assert.equal(pluginEventFired, 1); // listener cleanly removed on unload

  const csvMatcher = host.matcherFromManifest({ extensions: ['.csv', 'tsv'] });
  assert.equal(csvMatcher({ type: 'file', path: 'a/b.CSV' }), true);
  assert.equal(csvMatcher({ type: 'file', path: 'a/b.pdf' }), false);
  const html = host.buildSandboxHTML({ id: 'demo', code: 'console.log(1)', css: 'body{color:red}' }, { bufferId: 'demo:view' });
  assert.ok(html.includes('window.texturePlugin') && html.includes('console.log(1)') && html.includes('body{color:red}'));

  // Close + unregister cleans up properly.
  assert.equal(host.closeBuffer('csv-viewer'), true);
  assert.equal(csvCleaned, true);
  assert.deepEqual(unmounted, ['demo:view', 'csv-viewer']);
  assert.equal(host.closeBuffer('csv-viewer'), false);

  unregisterCsv();
  unregisterAction();
  offOpen();
  offClose();
  assert.equal(host.getBuffer('csv-viewer'), null);
  assert.equal(host.actionsFor('file').some(a => a.id === 'chat:attach'), false);

  console.log('plugins-test: all assertions passed');
})();
