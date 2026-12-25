// Texture in a browser or the Android app: stands in for the desktop app's preload (window.pi), talking to a Texture
// server over a WebSocket. Pi runs on the server; this page only shows it. What the desktop does with native windows
// (picking a folder, attaching files, opening files) is done here with the page's own dialogs.
(() => {
  const store = localStorage;
  // Served by the server itself, the page connects back to where it came from; the Android app asks where to go.
  const bundled = !/^https?:$/.test(location.protocol) || location.hostname === 'localhost' && !!window.Capacitor;
  const sameOrigin = !bundled;
  const clientId = crypto.randomUUID();
  let server = sameOrigin ? location.origin : store.getItem('textureServer') || '';
  let key = store.getItem('textureKey') || '';
  let socket, seq = 0, welcomed = false, listener, nextId = 1, retry = 0, retryTimer, everConnected = false;
  const pending = new Map(), waiting = [];

  // A pairing link, https://server/#key=..., carries the key: keep it and take it out of the address bar.
  const fromHash = new URLSearchParams(location.hash.slice(1)).get('key');
  if (fromHash && /^[\w-]{24,}$/.test(fromHash)) { key = fromHash; store.setItem('textureKey', key); }
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);

  // The Android app can also run the server on the phone itself (RuntimePlugin.java): set up once (about 100 MB of
  // Ubuntu, Node and Pi), then started whenever the app opens, before connecting to it like to any other server.
  const native = method => window.Capacitor.nativePromise('TextureRuntime', method, {});
  const canRunHere = bundled && !!window.Capacitor?.isNativePlatform?.();
  const onPhone = () => canRunHere && store.getItem('textureOnPhone') === '1';
  let phoneUp = false, phoneStarting = false;
  // Once it is set up: started with the app, with a line at the top while that takes.
  async function startPhone() {
    if (phoneStarting) return;
    phoneStarting = true;
    window.textureRuntimeProgress = setBanner;
    setBanner('Starting Pi on this phone…');
    try {
      const started = await native('startServer');
      server = started.url; key = started.key;
      store.setItem('textureInstalled', '1');
      store.setItem('textureServer', server); store.setItem('textureKey', key);
      phoneUp = true;
      connect();
      // A notice in the chat, not a popup: Pi works without the extra tools, so nothing has to stop for it.
      if (started.toolsError) setTimeout(() => typeof notice === 'function' ? notice(started.toolsError) : alert(started.toolsError), 1500);
    } catch (err) {
      setBanner(null);
      phoneFailed(err);
    } finally {
      phoneStarting = false;
      window.textureRuntimeProgress = null;
    }
  }
  // The first time: the install screen follows it. The page then starts again, as the phone's server is a hub with
  // device calls this page doesn't have yet. tapped: from the welcome, rather than picking up a setup the app was
  // closed on (textureInstalling), which goes on, or starts again where it can.
  async function setUpPhone(tapped) {
    if (phoneStarting) return;
    phoneStarting = true;
    store.setItem('textureInstalling', '1');
    window.textureRuntimeProgress = (text, step) => { if (step) welcome.progress(step); };
    whenPage(() => {
      welcome.install({ lift: tapped });
      // Its progress shows in a notification with the app out of sight, if you allow those.
      window.Capacitor.nativePromise('TextureNotify', 'requestPermission', {}).then(answer => {
        store.setItem('notifyAsked', '1');
        if (answer?.granted) welcome.meanwhile('You can use other apps meanwhile. The notification shows how far along it is.');
      }, () => {});
    });
    try {
      const started = await native('startServer');
      const first = store.getItem('textureInstalled') !== '1';
      store.setItem('textureServer', started.url); store.setItem('textureKey', started.key);
      store.setItem('textureOnPhone', '1'); store.setItem('textureInstalled', '1');
      if (first) store.setItem('textureReady', '1');
      welcome.finish(() => location.reload());
    } catch (err) {
      phoneFailed(err);
    } finally {
      phoneStarting = false;
      window.textureRuntimeProgress = null;
      store.removeItem('textureInstalling');
    }
  }
  function phoneFailed(err) {
    store.removeItem('textureOnPhone');
    whenPage(() => welcome.failed({ message: String(err.message ?? err), onRetry: () => setUpPhone(), onConnect: () => showConnect() }));
  }

  const wsURL = base => base.replace(/^http/, 'ws').replace(/\/+$/, '') + '/ws';
  function connect() {
    clearTimeout(retryTimer);
    // The server on the phone stops with the app: start it again first (quick once it's set up).
    if (onPhone() && !phoneUp) return startPhone();
    if (!server || !key) return canRunHere && !server ? showWelcome() : showConnect();
    let ws;
    try { ws = new WebSocket(wsURL(server)); } catch (err) { return showConnect(err.message); }
    socket = ws;
    let denied = false;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', key, clientId: sessionStorage.getItem('textureClient:' + server) ?? clientId, since: everConnected ? seq : undefined, workspace: store.getItem('textureFolder:' + server) || undefined }));
    ws.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.type === 'denied') { denied = true; return; }
      if (message.type === 'welcome') {
        welcomed = true; retry = 0;
        sessionStorage.setItem('textureClient:' + server, message.clientId); // this tab only: a reload keeps its chats
        setBanner(null);
        hideConnect();
        const wasConnected = everConnected;
        everConnected = true;
        if (message.resumed) for (const event of message.events) deliver(event);
        // Too much missed to catch up: rejoin what still runs. A server that restarted starts the folder over instead.
        else { seq = message.seq; if (wasConnected && message.known) deliver({ type: 'texture_resync' }); }
        for (const send of waiting.splice(0)) send();
        return;
      }
      if (message.type === 'event') return deliver(message.record);
      if (message.type === 'result') {
        const call = pending.get(message.id);
        if (!call) return;
        pending.delete(message.id);
        message.error != null ? call.reject(Error(message.error)) : call.resolve(message.result);
      }
    };
    ws.onclose = event => {
      if (socket !== ws) return;
      welcomed = false;
      if (onPhone()) phoneUp = false;
      for (const call of pending.values()) call.reject(Error('Lost the connection to the server'));
      pending.clear();
      if (denied || event.code === 4003) { store.removeItem('textureKey'); key = ''; return showConnect('The server refused that access key.'); }
      if (event.code === 4004) return setBanner('Texture is open in another window. Reload to use it here.');
      if (!everConnected) return showConnect('Could not reach the server at ' + server + '.');
      setBanner('Reconnecting to the server…');
      retryTimer = setTimeout(connect, Math.min(15_000, 500 * 2 ** retry++));
    };
  }
  function deliver(record) {
    if (record.type === 'texture_decide') return decideConflicts(record);
    if (record.seq) seq = Math.max(seq, record.seq);
    if (record.type === 'texture_workspace') store.setItem('textureFolder:' + server, record.cwd);
    listener?.(record);
  }
  // Coming back to the app (the phone woke up): reconnect at once rather than when the retry timer says.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && everConnected && (!socket || socket.readyState > 1)) { retry = 0; connect(); }
  });
  addEventListener('online', () => { if (everConnected && (!socket || socket.readyState > 1)) { retry = 0; connect(); } });

  function call(method, ...args) {
    return new Promise((resolve, reject) => {
      const send = () => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, args }));
      };
      if (welcomed && socket?.readyState === 1) send();
      else waiting.push(send);
    });
  }

  // A thin bar at the top while the connection is down.
  let banner;
  function setBanner(text) {
    banner ??= Object.assign(document.createElement('div'), { id: 'connection-banner', role: 'status' });
    if (!banner.isConnected) document.body.append(banner);
    banner.textContent = text ?? '';
    banner.hidden = !text;
  }

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }
  function modal(className, ...children) {
    const dialog = el('dialog', { className });
    dialog.append(...children);
    document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove());
    return dialog;
  }

  // A project moving between devices (on a phone that is a hub) found files changed on both sides: which to keep.
  function decideConflicts({ id, conflicts, movingSide, otherSide }) {
    const list = conflicts.slice(0, 12).join('\n') + (conflicts.length > 12 ? '\n… and ' + (conflicts.length - 12) + ' more' : '');
    const answer = choice => { dialog.close(); call('decided', id, choice).catch(() => {}); };
    const dialog = modal('connect-dialog',
      el('h2', { textContent: 'Changed in both places' }),
      el('p', { className: 'connect-note', textContent: conflicts.length + (conflicts.length === 1 ? ' file was' : ' files were') + ' changed both on ' + movingSide + ' and on ' + otherSide + ' since the chat last moved. The version you don’t keep is saved in a backup folder.' }),
      el('pre', { className: 'runtime-test-output', textContent: list }),
      el('div', { className: 'actions' },
        el('button', { type: 'button', textContent: 'Cancel', onclick: () => answer(null) }),
        el('button', { type: 'button', textContent: 'Keep ' + otherSide + '’s', onclick: () => answer('to') }),
        el('button', { type: 'button', className: 'primary', textContent: 'Use ' + movingSide + '’s', onclick: () => answer('from') })));
    dialog.addEventListener('cancel', event => { event.preventDefault(); answer(null); });
    dialog.showModal();
  }

  // Where to connect and with which key; shown until the server accepts. A new install of the app starts with the
  // welcome, where running Pi on the phone itself is the other choice.
  const welcome = window.textureWelcome;
  const whenPage = show => document.body ? show() : addEventListener('DOMContentLoaded', show, { once: true });
  function showWelcome() {
    whenPage(() => welcome.welcome({ installed: store.getItem('textureInstalled') === '1', onRun: () => setUpPhone(true), onConnect: () => showConnect() }));
  }
  function showConnect(problem) {
    whenPage(() => welcome.connect({
      address: sameOrigin ? null : server, key, problem, onBack: canRunHere ? showWelcome : null,
      onSubmit: (address, secret) => {
        if (!sameOrigin) {
          let url;
          try { url = new URL(address); } catch { return 'That is not a web address.'; }
          // Over plain HTTP the key travels unencrypted: fine at home, not across the internet.
          const home = /^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[?::1\]?$|[\w-]+\.local$)/.test(url.hostname);
          if (url.protocol === 'http:' && !home && !confirm(url.host + ' does not use HTTPS, so your access key would be sent unencrypted. Connect anyway?')) return 'Not connected.';
          server = url.origin;
          store.setItem('textureServer', server);
        }
        key = secret;
        store.setItem('textureKey', key);
        connect();
      },
    }));
  }
  function hideConnect() { if (welcome.screen && welcome.screen !== 'ready') welcome.close(); }

  // Open folder: browse the server's folders, or make a new one.
  async function pickFolder() {
    const info = await call('info');
    let current = info.workspace || info.projects;
    const list = el('ul', { className: 'folder-list' });
    const where = el('p', { className: 'folder-path' });
    const problem = el('p', { className: 'connect-note error', hidden: true });
    const go = async path => {
      try {
        const listing = await call('listDirs', path);
        current = listing.path;
        where.textContent = current;
        const rows = [];
        if (listing.parent) rows.push(el('li', {}, el('button', { type: 'button', textContent: '↑ ..', onclick: () => go(listing.parent) })));
        for (const name of listing.dirs) rows.push(el('li', {}, el('button', { type: 'button', textContent: name, onclick: () => go(listing.path.replace(/\/$/, '') + '/' + name) })));
        if (!listing.dirs.length) rows.push(el('li', { className: 'folder-empty', textContent: 'No folders here' }));
        list.replaceChildren(...rows);
        problem.hidden = true;
      } catch (err) { problem.textContent = err.message; problem.hidden = false; }
    };
    const shortcuts = el('div', { className: 'folder-shortcuts' },
      el('button', { type: 'button', textContent: 'Projects', onclick: () => go(info.projects) }),
      el('button', { type: 'button', textContent: 'Home', onclick: () => go(info.home) }),
      el('button', { type: 'button', textContent: 'New folder', onclick: async () => {
        const name = prompt('Name of the new folder in ' + current);
        if (!name) return;
        try { await go(await call('makeDir', current, name)); } catch (err) { problem.textContent = err.message; problem.hidden = false; }
      } }));
    const dialog = modal('folder-dialog',
      el('h2', { textContent: 'Open a folder on the server' }), shortcuts, where, list, problem,
      el('div', { className: 'actions' },
        el('button', { type: 'button', textContent: 'Cancel', onclick: () => dialog.close() }),
        el('button', { type: 'button', className: 'primary', textContent: 'Open this folder', onclick: async () => {
          try { await call('setFolder', current); dialog.close(); } catch (err) { problem.textContent = err.message; problem.hidden = false; }
        } })));
    dialog.showModal();
    await go(current);
  }

  // Attach: images go into the prompt; other files are uploaded and given to Pi as a path on the server.
  const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  const base64 = file => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  // Picked or pasted files: images travel with the prompt, other files are uploaded to the server.
  async function sendFiles(files) {
    const out = [];
    for (const file of files) {
      if (file.size > 25 * 1024 * 1024) { alert(file.name + ' is over 25 MB.'); continue; }
      const data = await base64(file);
      const name = file.name || 'Pasted file' + (file.type.startsWith('image/') ? '.' + file.type.split('/')[1] : '');
      if (imageTypes.includes(file.type) && file.size <= 10 * 1024 * 1024) out.push({ kind: 'image', name, mimeType: file.type, data });
      else out.push(await call('upload', name, data));
    }
    return out;
  }
  function pickFiles() {
    return new Promise(resolve => {
      const input = el('input', { type: 'file', multiple: true });
      input.addEventListener('change', () => resolve(sendFiles(input.files)));
      input.addEventListener('cancel', () => resolve([]));
      input.click();
    });
  }

  // A file link in the chat: the file is on the server, so it is shown here.
  async function openPath(target) {
    const file = await call('readFile', target);
    let body;
    if (file.text != null) body = el('pre', { className: 'file-text', textContent: file.text });
    else if (file.image) body = el('img', { className: 'file-image', src: 'data:' + file.image + ';base64,' + file.data, alt: file.path });
    else if (file.dirs) body = el('pre', { className: 'file-text', textContent: file.dirs.join('\n') || '(empty folder)' });
    else body = el('p', { textContent: file.tooBig ? 'This file is too big to show here (' + Math.round(file.size / 1024 / 1024) + ' MB).' : 'This file is not text, so it is not shown here.' });
    const dialog = modal('file-dialog', el('h2', { textContent: file.path }), body,
      el('div', { className: 'actions' }, el('button', { type: 'button', textContent: 'Close', onclick: () => dialog.close() })));
    dialog.showModal();
    return { action: 'shown', path: file.path };
  }

  const artifactURL = name => server.replace(/\/+$/, '') + '/artifact/' + encodeURIComponent(name);
  // Saves a file from the server, or (on a phone that keeps your devices) from one of them. The Android app hands the
  // address to the phone's browser, which has a downloads folder; the page itself can't save files there.
  async function downloadFile(device, target) {
    const id = device && device !== 'local' ? await call('deviceFileTicket', device, target) : await call('fileTicket', target);
    const url = server.replace(/\/+$/, '') + '/download/' + id;
    if (bundled) return void window.open(url, '_blank', 'noopener,noreferrer');
    const link = el('a', { href: url, download: '' });
    document.body.append(link); link.click(); link.remove();
  }
  const passthrough = ['openChat', 'adoptChat', 'closeChat', 'prompt', 'abort', 'files', 'resolvePaths', 'sessions', 'rpc', 'artifact',
    'packages', 'togglePackageResource', 'togglePackageResources', 'packageReadme', 'saveDefaults', 'installPackage', 'removePackage', 'packageUpdates', 'updatePackage', 'updatePackages', 'connectors', 'connectorStates', 'connectorCatalog', 'connectorReadme', 'addConnector', 'toggleConnectors', 'removeConnector', 'connectorLogin', 'connectorLogout', 'loginProviders', 'login', 'loginAnswer', 'loginCancel', 'logout', 'searchPackages', 'catalogPage', 'usage', 'openSessionFile', 'openSessionFolder', 'openListedFolder', 'readTranscript', 'projectHolder', 'searchSessions',
    'reply', 'running', 'attachChat', 'fileInfo', 'fileData', 'filePreview'];
  // The phone's own server keeps your devices too (TEXTURE_HUB in server.cjs): the desktop's device calls.
  const hubCalls = onPhone() ? ['devices', 'putDevice', 'removeDevice', 'deviceCall', 'deviceSessions', 'projectOwner', 'takeOverProject', 'openLinkedFolder',
    'deviceFolder', 'deviceUpload', 'moveChat', 'copyPiSetup', 'pullPiSetup', 'deviceFilePreview'] : [];
  window.pi = {
    ...Object.fromEntries([...passthrough, ...hubCalls].map(name => [name, (...args) => call(name, ...args)])),
    remote: true,
    hub: onPhone(),
    pageURL: artifactURL,
    folder: pickFolder,
    pickFiles,
    pasteFiles: sendFiles,
    openPath,
    downloadFile,
    openExternal: async url => {
      if (!/^(?:https?:\/\/|mailto:)/i.test(url)) throw Error('Unsupported link');
      window.open(url, '_blank', 'noopener,noreferrer');
      return { action: 'external', url };
    },
    openArtifact: async name => { window.open(artifactURL(name), '_blank', 'noopener,noreferrer'); },
    copyText: text => navigator.clipboard.writeText(text),
    showPackagePath: async path => { throw Error('That folder is on the server: ' + path); },
    onEvent: callback => { listener = callback; },
    disconnect: async () => {
      if (onPhone()) { store.removeItem('textureOnPhone'); await native('stopServer').catch(() => {}); }
      store.removeItem('textureKey'); store.removeItem('textureServer'); location.reload();
    },
  };
  if (canRunHere && store.getItem('textureInstalling') === '1') setUpPhone();
  else connect();
  // Just set up: Pi still needs a model provider. Texture connects behind this screen.
  if (onPhone() && store.getItem('textureReady') === '1') {
    const leave = () => { store.removeItem('textureReady'); welcome.close(); };
    whenPage(() => welcome.ready({ onSkip: leave, onSignIn: () => { leave(); openLogin(); } }));
  }
})();
