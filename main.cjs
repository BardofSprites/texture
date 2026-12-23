const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, powerMonitor, protocol, safeStorage, session, shell } = require('electron');
const { execFile } = require('node:child_process');
const { basename, dirname, isAbsolute, join, resolve } = require('node:path');
const { homedir } = require('node:os');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { mkdir, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { createBackend, attachment, mergeUsage } = require('./backend.cjs');
const handoffs = require('./handoff.cjs');
const { createDevices } = require('./devices.cjs');
const pisetup = require('./pisetup.cjs');

protocol.registerSchemesAsPrivileged([{ scheme: 'texture-artifact', privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false } }]);

const page = join(__dirname, 'index.html');
const smoke = process.argv.includes('--smoke-test');
let win;

// Everything that is not Electron's own (starting Pi, chat history, packages, usage) is in backend.cjs, shared with
// the server. This window is its one client.
const smokeAgentDir = () => join(app.getPath('userData'), 'smoke-agent');
const backend = createBackend({ smoke, dataDir: app.getPath('userData'), piEnv: () => smoke ? { ...process.env, PI_CODING_AGENT_DIR: smokeAgentDir() } : process.env });
const client = backend.connect(record => { if (win && !win.isDestroyed()) win.webContents.send('pi:event', record); });
const { artifactPath, sessionRoot } = backend;
const stopAll = () => backend.stopAll();
const setWorkspace = cwd => client.setWorkspace(cwd);

function assertParent(event) {
  if (event.sender !== win?.webContents || event.senderFrame?.url !== pathToFileURL(page).href) {
    throw Error('Unexpected IPC sender');
  }
}
function handle(channel, fn) {
  ipcMain.handle('pi:' + channel, (event, ...args) => {
    assertParent(event);
    return fn(...args);
  });
}
for (const [name, fn] of Object.entries(client.handlers)) if (name !== 'resolvePaths' && name !== 'usage') handle(name, fn);
// Paths in a chat on a server name its copy of this folder there: they link to the same files here.
handle('resolvePaths', async tokens => {
  if (!Array.isArray(tokens)) throw Error('Invalid paths');
  const remotes = Object.values(devices.link(client.workspace).devices).map(l => l.remote);
  const here = token => { const r = remotes.find(r => token === r || token.startsWith(r + '/')); return r ? client.workspace + token.slice(r.length) : token; };
  const mapped = tokens.map(t => typeof t === 'string' ? here(t) : t);
  const found = await client.handlers.resolvePaths(mapped);
  return Object.fromEntries(tokens.map((t, i) => [t, found[mapped[i]]]).filter(([, path]) => path));
});

handle('openArtifact', async (name, title) => {
  artifactPath(name);
  if (typeof title !== 'string' || title.length > 200) throw Error('Invalid artifact title');
  const preview = new BrowserWindow({
    width: 1000, height: 760, minWidth: 420, minHeight: 320,
    title: title || 'Webpage preview', backgroundColor: '#ffffff',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  preview.setMenuBarVisibility(false);
  preview.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  preview.webContents.on('will-navigate', event => event.preventDefault());
  lockFrames(preview.webContents);
  await preview.loadURL(pageURLFor(name));
});
handle('folder', async () => {
  const { filePaths, canceled } = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (!canceled && filePaths[0] && win && !win.isDestroyed()) setWorkspace(filePaths[0]);
});
// Links in the chat. Web links open in the browser; file paths open in their default app, except files that could
// run as programs, which are shown in their folder instead. In the smoke test nothing is opened, only reported.
const runnable = new RegExp('\\.(?:exe|com|bat|cmd|msi|scr|ps1|vbs|jse|wsf|sh|bash|zsh|fish|command|tool|app|desktop|appimage|run|bin|jar|lnk|url|reg|deb|rpm|pkg|dmg|iso'
  + (process.platform === 'win32' ? '|js|py|pyw|pl|rb' : '') + ')$', 'i'); // Windows runs these scripts when opened.
handle('openPath', async target => {
  const path = client.resolveLink(target);
  const info = path && await stat(path).catch(() => null);
  if (!info) throw Error('File not found: ' + target);
  const action = info.isFile() && (runnable.test(path) || (process.platform !== 'win32' && info.mode & 0o111)) ? 'reveal' : 'open';
  if (!smoke) {
    if (action === 'reveal') shell.showItemInFolder(path);
    else { const failure = await shell.openPath(path); if (failure) throw Error(failure); }
  }
  return { action, path };
});
// Copy buttons and /copy. The smoke test keeps the text instead of replacing what you have on the clipboard.
let smokeCopied;
handle('copyText', text => {
  if (typeof text !== 'string' || text.length > 5_000_000) throw Error('Invalid text');
  if (smoke) smokeCopied = text; else clipboard.writeText(text);
});
if (smoke) handle('smokeCopied', () => smokeCopied);
handle('openExternal', async url => {
  if (typeof url !== 'string' || !/^(?:https?:\/\/|mailto:)/i.test(url) || url.length > 8192) throw Error('Unsupported link');
  if (!smoke) await shell.openExternal(url);
  return { action: 'external', url };
});
// The composer's + button: images are attached to the prompt, other files become @path references Pi can read.
handle('pickFiles', async () => {
  const { filePaths, canceled } = smoke
    ? { filePaths: [join(__dirname, 'main.cjs'), join(app.getPath('userData'), 'smoke pixel.png')] }
    : await dialog.showOpenDialog(win, { title: 'Attach files', defaultPath: client.workspace, properties: ['openFile', 'multiSelections'] });
  if (canceled) return [];
  return Promise.all(filePaths.map(path => attachment(path, client.workspace)));
});
// Files pasted into the message box from a file manager: attached the same way as files picked with +.
handle('attachPaths', paths => {
  if (!Array.isArray(paths) || paths.length > 100 || !paths.every(p => typeof p === 'string' && isAbsolute(p))) throw Error('Invalid paths');
  return Promise.all(paths.map(path => attachment(path, client.workspace)));
});
// Right-click in a window: the usual edit menu (Electron shows none by default), with spelling fixes in fields. Text
// selected in the chat gets Reply first (textureReply in renderer.js).
function editMenu(contents) {
  contents.on('context-menu', async (_event, params) => {
    const { editFlags: can, isEditable, selectionText, misspelledWord, dictionarySuggestions } = params;
    const items = [];
    if (isEditable && misspelledWord) {
      for (const word of dictionarySuggestions.slice(0, 5)) items.push({ label: word, click: () => contents.replaceMisspelling(word) });
      items.push({ label: 'Add to dictionary', click: () => contents.session.addWordToSpellCheckerDictionary(misspelledWord) }, { type: 'separator' });
    }
    if (isEditable) items.push({ role: 'cut', enabled: can.canCut }, { role: 'copy', enabled: can.canCopy }, { role: 'paste', enabled: can.canPaste }, { type: 'separator' }, { role: 'selectAll', enabled: can.canSelectAll });
    else if (selectionText.trim()) {
      const canReply = await contents.executeJavaScript('window.textureCanReply ? window.textureCanReply() : false').catch(() => false);
      if (canReply === true) items.push({ label: 'Reply', accelerator: keyFor('reply', 'CmdOrCtrl+Shift+Q'), registerAccelerator: false, click: () => contents.executeJavaScript('window.textureReply && window.textureReply()').catch(() => {}) }, { type: 'separator' });
      items.push({ role: 'copy', enabled: can.canCopy });
    }
    if (contents.isDestroyed()) return;
    if (items.length) Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(contents) ?? undefined });
  });
}
app.on('web-contents-created', (_event, contents) => { if (contents.getType() === 'window') editMenu(contents); });
handle('showPackagePath', path => {
  if (typeof path !== 'string' || !isAbsolute(path)) throw Error('Invalid path');
  if (!smoke) shell.showItemInFolder(path);
  return { action: 'reveal', path };
});

if (smoke) handle('smokeDataDir', () => app.getPath('userData'));
if (smoke) handle('smokeFrame', async () => {
  const frame = win.webContents.mainFrame.frames.find(frame => frame.url.startsWith('texture-artifact://preview/'));
  if (!frame) return undefined;
  // The sandboxed preview refuses injected scripts, so read the sanitized file it loaded.
  return readFile(artifactPath(decodeURIComponent(new URL(frame.url).pathname.slice(1))), 'utf8');
});

// Takes PATH from the user's login shell, as a terminal would have it, so the installed app finds pi.
function loginPath() {
  return new Promise(resolve => {
    execFile(process.env.SHELL || '/bin/sh', ['-ilc', 'printf "\\n__PATH__%s" "$PATH"'], { timeout: 5000, encoding: 'utf8' }, (_error, stdout) => {
      const found = /__PATH__(.*)$/.exec(stdout ?? '')?.[1]?.trim();
      if (found) process.env.PATH = [...new Set([...found.split(':'), ...(process.env.PATH ?? '').split(':')])].filter(Boolean).join(':');
      resolve();
    });
  });
}

// Devices: this computer and your Texture servers (devices.cjs). Chats on a server show in this window like local
// ones: calls for them go over that server's connection, and its events come back tagged with the device.
// The smoke test keeps its own device list, so it never reaches your servers (or waits on them).
const deviceDir = smoke ? join(app.getPath('userData'), 'smoke-devices') : app.getPath('userData');
if (smoke) require('fs').mkdirSync(deviceDir, { recursive: true });
let pushTimer, lastOnline = ''; // usage sent to servers: see pushUsageSoon below
const devices = createDevices({
  file: join(deviceDir, 'devices.json'),
  linksFile: join(deviceDir, 'handoffs.json'),
  legacy: join(deviceDir, 'server.json'),
  safeStorage,
  onEvent: (device, record) => { if (win && !win.isDestroyed()) win.webContents.send('pi:event', { ...record, device }); },
  onChange: () => { if (win && !win.isDestroyed()) win.webContents.send('pi:event', { type: 'texture_devices' }); pushUsageSoon(); },
});
const devicesReady = devices.load().catch(error => console.error(error));

// Usage across devices: the Usage tab adds up this computer's chats and every server's that is online (and what other
// computers sent those servers), and this computer sends its own to each server, so its Usage tab (on a phone, say)
// counts the chats here too. Sent every 10 minutes, when a server comes online, and whenever Usage opens here.
const withTimeout = (promise, ms, what) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(Error('No answer from ' + what)), ms))]);
function pushUsage(own) {
  for (const id of devices.online()) devices.conn(id).call('putUsage', devices.me(), own).catch(() => {});
}
function pushUsageSoon() {
  if (smoke) return;
  const online = devices.online?.().join() ?? '';
  if (online === lastOnline) return;
  lastOnline = online;
  clearTimeout(pushTimer);
  if (online) pushTimer = setTimeout(async () => pushUsage(await client.handlers.usage()), 5000);
}
if (!smoke) setInterval(async () => { await devicesReady; if (devices.online().length) pushUsage(await client.handlers.usage()); }, 10 * 60_000).unref?.();
// A server names its copy of a folder that moved there by its own path: count it under the path here.
function localPaths(id, usage) {
  const pairs = devices.linkedFolders().map(local => [devices.link(local).devices[id]?.remote, local]).filter(([remote]) => remote);
  const here = path => { if (typeof path !== 'string') return path; const pair = pairs.find(([r]) => path === r || path.startsWith(r + '/')); return pair ? pair[1] + path.slice(pair[0].length) : path; };
  return { ...usage, sessions: usage.sessions.map(s => ({ ...s, cwd: here(s.cwd) })) };
}
handle('usage', async () => {
  await devicesReady;
  const own = await client.handlers.usage();
  const me = devices.me();
  pushUsage(own);
  const parts = [{ device: { ...me, here: true }, usage: own }], others = new Map(), unreachable = [];
  await Promise.all(devices.ids().map(async id => {
    const name = devices.name(id);
    if (!devices.online().includes(id)) return unreachable.push(name);
    try {
      const shared = await withTimeout(devices.conn(id).call('usageShare', me.id), 30_000, name);
      parts.push({ device: { id, name }, usage: localPaths(id, shared.own) });
      // Another computer that sent its usage to several servers: its latest copy.
      for (const other of shared.others ?? []) if (!(others.get(other.device.id)?.device.at >= other.device.at)) others.set(other.device.id, other);
    } catch { unreachable.push(name); }
  }));
  return { ...mergeUsage([...parts, ...others.values()]), unreachable };
});
// A folder a server has now is read-only here (see moveChat below).
backend.setLock(cwd => { const owner = devices.ownerOf(cwd); return owner === 'local' ? null : devices.name(owner); });
handle('devices', async () => { await devicesReady; return devices.list(); });
handle('putDevice', async (id, fields) => {
  await devicesReady;
  return devices.put(id, fields, async (url, key) => (await handoffs.connect(url, key)).close());
});
handle('removeDevice', async id => { await devicesReady; return devices.remove(id); });
// What the window may ask a server for: the chat calls, and reading its chats for this folder.
const deviceMethods = new Set(['openChat', 'adoptChat', 'closeChat', 'running', 'attachChat', 'prompt', 'abort', 'rpc', 'reply', 'readTranscript', 'saveDefaults', 'searchSessions',
  // The Packages tab, switched to a server: its own Pi packages.
  'packages', 'togglePackageResources', 'packageReadme', 'installPackage', 'removePackage', 'packageUpdates', 'updatePackage', 'updatePackages',
  // Signing in to model providers on a server.
  'loginProviders', 'login', 'loginAnswer', 'loginCancel', 'logout']);
handle('deviceCall', async (id, method, args) => {
  await devicesReady;
  if (!deviceMethods.has(method) || !Array.isArray(args)) throw Error('Unknown request');
  if (method === 'openChat') await serverFolder(id); // its Pi starts in the server's copy of this folder
  return devices.conn(id).call(method, ...args);
});
// The server's folder for this one, which its connection is switched to before listing or opening its chats there.
async function serverFolder(id) {
  const link = devices.link(client.workspace).devices[id];
  if (!link) return null;
  const conn = devices.conn(id);
  if (conn.workspace !== link.remote) await conn.call('setFolder', link.remote);
  return link.remote;
}
// The chats of this folder on each server it was moved to, and where each chat moved last. A chat that was moved
// has a copy on both sides; the history shows the one on the device it is on now.
handle('deviceSessions', async () => {
  await devicesReady;
  const local = client.workspace, link = devices.link(local), owner = devices.ownerOf(local);
  const lists = await Promise.all(Object.keys(link.devices).filter(id => devices.ids().includes(id)).map(async id => {
    try {
      if (!await serverFolder(id)) return null;
      const conn = devices.conn(id);
      // Taken over while the server was out of reach: it learns now that the project is here.
      if (owner !== id && !link.devices[id].released) {
        await conn.call('releaseProject', link.devices[id].remote, devices.name(owner)).then(() => devices.setReleased(local, id, true), () => {});
      }
      const [sessions, running] = await Promise.all([conn.call('sessions'), conn.call('running')]);
      return { device: id, sessions: sessions.filter(s => s.here !== false), running }; // that folder's chats only
    } catch { return null; }
  }));
  // Your other folders' chats on servers, so they are listed (in their place) before you open those folders. Only
  // servers that are connected are asked, so one out of reach doesn't hold the list up.
  const home = homedir(), folderName = cwd => cwd === home || cwd.startsWith(home + '/') ? '~' + cwd.slice(home.length) : cwd;
  const owners = {};
  const others = devices.linkedFolders().filter(cwd => cwd !== local).flatMap(cwd => {
    owners[cwd] = devices.ownerOf(cwd);
    return Object.entries(devices.link(cwd).devices).filter(([id]) => devices.ids().includes(id) && devices.conn(id).status === 'online')
      .map(async ([id, { remote }]) => {
        try { return { device: id, cwd, folder: folderName(cwd), sessions: await devices.conn(id).call('folderSessions', remote), running: [] }; }
        catch { return null; }
      });
  });
  return { lists: [...lists, ...await Promise.all(others)].filter(Boolean), owner, ownerName: devices.name(owner), owners };
});
// Matches the window background to the theme, so a resize or reload shows no flash of another colour.
handle('setTheme', bg => {
  if (win && !win.isDestroyed() && typeof bg === 'string' && /^#[0-9a-f]{6}$/i.test(bg)) win.setBackgroundColor(bg);
});
// The shortcuts as Settings has them (the page handles the keys; the menus only show them): action -> accelerator,
// or null for none. Anything that isn't a plain accelerator is left off rather than trusted.
let menuKeys = {};
handle('setShortcuts', keys => {
  if (!keys || typeof keys !== 'object') return;
  const valid = value => typeof value === 'string' && /^(CmdOrCtrl\+)?(Alt\+)?(Shift\+)?([A-Z0-9]|F\d{1,2}|[,./;'[\]\\\-=`]|Space|Enter|Backspace|Delete|Tab|Escape|Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert)$/.test(value);
  menuKeys = Object.fromEntries(Object.entries(keys).map(([id, value]) => [id, valid(value) ? value : null]));
  appMenu();
});
// Brings the window to the front (a click on a "Pi finished" notification).
handle('focusWindow', () => { if (!win || win.isDestroyed()) return; if (win.isMinimized()) win.restore(); win.show(); win.focus(); });
// Switching to one of your folders that is linked to a server, for opening its chats there or starting one.
handle('openLinkedFolder', async cwd => {
  await devicesReady;
  if (typeof cwd !== 'string' || !devices.linkedFolders().includes(cwd)) throw Error('Unknown folder');
  if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw Error('This folder no longer exists: ' + cwd);
  if (cwd !== client.workspace) setWorkspace(cwd);
});
// Who has this folder now, for the page: 'local' or a server's id.
handle('projectOwner', async () => { await devicesReady; const owner = devices.ownerOf(client.workspace); return { owner, name: devices.name(owner) }; });
// The server that has this folder can't be reached: work on it here anyway. What changed there since it last moved
// comes back as a conflict, or as chats that replace this computer's (kept in a backup), when the project next moves.
handle('takeOverProject', async () => {
  await devicesReady;
  const local = client.workspace, owner = devices.ownerOf(local);
  if (owner === 'local') return;
  await devices.setOwner(local, 'local');
  await devices.setReleased(local, owner, false);
  // The server learns it when it can be reached again (see deviceSessions); this doesn't wait for it.
  devices.conn(owner).call('releaseProject', devices.link(local).devices[owner].remote, devices.name('local'))
    .then(() => devices.setReleased(local, owner, true), () => {});
});
handle('deviceFolder', async id => { await devicesReady; return serverFolder(id); });
// A file outside the project, attached to a chat on a server: copied there first.
handle('deviceUpload', async (id, path) => {
  await devicesReady;
  if (typeof path !== 'string' || !isAbsolute(path)) throw Error('Invalid path');
  const info = await stat(path);
  if (!info.isFile() || info.size > 25 * 1024 * 1024) throw Error(basename(path) + ' is too big to send to ' + devices.name(id) + ' (25 MB at most).');
  return devices.conn(id).call('upload', basename(path), (await readFile(path)).toString('base64'));
});
powerMonitor.on('resume', () => devices.wakeAll());
// Copies this computer's Pi setup (packages, extensions, skills, prompts, settings) to a server, which then installs
// the packages. Sign-ins and API keys go only when you ask.
handle('copyPiSetup', async (id, { includeAuth = false } = {}) => {
  await devicesReady;
  const setup = await pisetup.gather({ includeAuth: includeAuth === true });
  const result = await devices.conn(id).call('applyPiSetup', { files: setup.files });
  return { ...result, left: setup.left };
});
// The other way: a server's Pi setup copied to this computer, which then installs the packages it lists. What it
// replaces here is kept in Texture's settings folder, under pi-setup-backups.
handle('pullPiSetup', async (id, { includeAuth = false } = {}) => {
  await devicesReady;
  const setup = await devices.conn(id).call('readPiSetup', { includeAuth: includeAuth === true }).catch(err => {
    if (/Unknown request/.test(err?.message)) throw Error(devices.name(id) + ' runs an older Texture server: update it to copy its setup here.');
    throw err;
  });
  const backup = join(app.getPath('userData'), 'pi-setup-backups', new Date().toISOString().replace(/[:.]/g, '-'));
  const result = await pisetup.apply({ files: setup.files }, backup);
  return { ...result, left: setup.left };
});

// Conflicts: files changed on both sides since the last move. One choice settles them all; either way, what is
// replaced is kept in a backup.
async function decide(conflicts, movingSide, otherSide) {
  const list = conflicts.slice(0, 12).join('\n') + (conflicts.length > 12 ? '\n… and ' + (conflicts.length - 12) + ' more' : '');
  const { response } = await dialog.showMessageBox(win, {
    type: 'question', title: 'Changed in both places',
    message: conflicts.length + (conflicts.length === 1 ? ' file was' : ' files were') + ' changed both on ' + movingSide + ' and on ' + otherSide + ' since the chat last moved.',
    detail: list + '\n\nThe version you do not keep is saved in a backup folder.',
    buttons: ['Use ' + movingSide + '’s', 'Keep ' + otherSide + '’s', 'Cancel'], defaultId: 0, cancelId: 2, noLink: true,
  });
  return ['from', 'to', null][response];
}
const backupsDir = () => join(app.getPath('userData'), 'handoff-backups');
const progress = text => { if (win && !win.isDestroyed()) win.webContents.send('pi:event', { type: 'texture_handoff', text }); };
let moving = false;

// Moves a folder (its files, all its chats, and the right to work on it) from the device that has it to another one;
// server to server goes through here. The folder is the open one, or folder: another of yours (from its heading in
// the sidebar). sessionFile is the chat in front: resolves where it is after the move ({ session }), or null if you
// cancelled.
handle('moveChat', async ({ sessionFile, to, folder } = {}) => {
  await devicesReady;
  if (moving) throw Error('A project is already moving.');
  const elsewhere = folder != null && folder !== client.workspace;
  if (elsewhere && (typeof folder !== 'string' || !isAbsolute(folder) || resolve(folder) !== folder || sessionFile != null)) throw Error('Unknown folder');
  if (elsewhere && !(await stat(folder).catch(() => null))?.isDirectory()) throw Error('This folder no longer exists: ' + folder);
  const local = elsewhere ? folder : client.workspace, from = devices.ownerOf(local);
  if (!['local', ...devices.ids()].includes(to) || from === to) throw Error('Unknown device');
  if (sessionFile != null && typeof sessionFile !== 'string') throw Error('Invalid chat');
  if (from === 'local' && backend.busyIn(local)) throw Error('A chat is still working in this folder. Wait for it to finish, or stop it.');
  moving = true;
  try {
    let session = sessionFile, chats = 0;
    if (from !== 'local') {
      const link = devices.link(local).devices[from];
      if (!link) throw Error('This folder has no copy on ' + devices.name(from) + '.');
      progress('Moving to ' + devices.name('local') + '…');
      const result = await handoffs.handoff({
        server: await devices.credentials(from), link: { local, ...link }, direction: 'down', session, holder: devices.name(to), progress,
        decide: conflicts => decide(conflicts, devices.name(from), devices.name('local')), localSessions: sessionRoot, backups: backupsDir(),
      });
      if (!result) return null;
      await devices.setLink(local, from, { remote: link.remote, base: result.base, released: true });
      await devices.setOwner(local, 'local');
      session = result.session; chats += result.chats;
    } else if (session && dirname(session) !== await sessionRoot(local)) throw Error('Move a chat of this folder.');
    if (to !== 'local') {
      const server = await devices.credentials(to);
      let link = devices.link(local).devices[to];
      if (!link) link = { remote: await freeFolder(server, local), base: null };
      progress('Moving to ' + server.name + '…');
      const result = await handoffs.handoff({
        server, link: { local, ...link }, direction: 'up', session, progress,
        decide: conflicts => decide(conflicts, devices.name('local'), server.name), localSessions: sessionRoot, backups: backupsDir(),
      });
      if (!result) return null;
      await devices.setLink(local, to, { remote: link.remote, base: result.base });
      await devices.setOwner(local, to);
      session = result.session; chats += result.chats;
      if (!elsewhere) await serverFolder(to);
    }
    return { session, chats };
  } finally { moving = false; progress(null); }
});
// A folder on the server for a project moved there the first time: its name, or its name with a number if a
// project of that name is there already.
async function freeFolder(server, local) {
  const conn = await handoffs.connect(server.url, server.key);
  try {
    const { projects } = await conn.call('syncInfo');
    const name = basename(local).replace(/[^\w.-]+/g, '-').replace(/^[.-]+/, '') || 'project';
    for (let n = 1; ; n++) {
      const path = projects + '/' + name + (n > 1 ? '-' + n : '');
      if (await conn.call('syncManifest', path) == null) return path;
    }
  } finally { conn.close(); }
}

// The app menu. It keeps its shortcuts working, but on Linux and Windows the window has no title bar or menu bar:
// the ☰ button in its top corner opens this menu, which also minimizes, maximizes and closes the window, and the
// app's top bar moves it. (macOS keeps its own title bar and shows the menu in the system's menu bar.)
const tell = action => () => { if (win && !win.isDestroyed()) win.webContents.send('pi:event', { type: 'texture_menu', action }); };
// An action's keys for the menus: what Settings set, or the default until the page has said.
const keyFor = (id, fallback) => (id in menuKeys ? menuKeys[id] : fallback) ?? undefined;
function appMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [
      // The page handles these shortcuts itself (so the browser app has them too); the menu only shows them.
      { label: 'New chat', accelerator: keyFor('new', 'CmdOrCtrl+N'), registerAccelerator: false, click: tell('new') },
      { label: 'Open folder…', accelerator: keyFor('folder', 'CmdOrCtrl+O'), registerAccelerator: false, click: tell('folder') },
      { type: 'separator' },
      { label: 'Packages', accelerator: keyFor('packages', 'CmdOrCtrl+P'), registerAccelerator: false, click: tell('packages') },
      { label: 'Usage', accelerator: keyFor('usage', 'CmdOrCtrl+U'), registerAccelerator: false, click: tell('usage') },
      { label: 'Settings', accelerator: keyFor('settings', 'CmdOrCtrl+,'), registerAccelerator: false, click: tell('settings') },
      { type: 'separator' },
      process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      // Ctrl+B is the page's own shortcut; the menu shows it without taking it over.
      { label: 'Toggle sidebar', accelerator: keyFor('sidebar', 'CmdOrCtrl+B'), registerAccelerator: false, click: tell('sidebar') },
      { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'toggleDevTools' },
    ] },
    { label: 'Window', submenu: [
      { role: 'minimize' },
      { label: 'Maximize', click: () => { if (win?.isMaximized()) win.unmaximize(); else win?.maximize(); } },
      { role: 'togglefullscreen', label: 'Full screen' },
      { type: 'separator' },
      { role: 'close', label: 'Close window' },
    ] },
    { role: 'help', submenu: [
      { label: 'Texture on GitHub', click: () => shell.openExternal('https://github.com/RIGIK93/texture') },
      { label: 'Pi on GitHub', click: () => shell.openExternal('https://github.com/earendil-works/pi') },
    ] },
  ]));
}
// The window buttons in the top corner, and whether the window is maximized (for the middle button's icon).
handle('windowControl', action => {
  if (!win) return false;
  if (action === 'minimize') win.minimize();
  else if (action === 'maximize') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
  else if (action === 'close') win.close();
  return win.isMaximized();
});
// The corner button: the menu opens under it (x, y in the page's pixels).
handle('appMenu', (x, y) => {
  if (!win) return;
  const zoom = win.webContents.getZoomFactor();
  Menu.getApplicationMenu()?.popup({ window: win, x: Math.round(x * zoom), y: Math.round(y * zoom) });
});

async function open() {
  if (process.platform === 'darwin') app.dock?.setIcon(join(__dirname, 'icon.png'));
  win = new BrowserWindow({
    width: 1080, height: 800, minWidth: 420, minHeight: 540,
    ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }), // no title bar: see appMenu
    backgroundColor: '#1f1e1d', show: !smoke, icon: join(__dirname, 'icon.png'),
    webPreferences: { preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, additionalArguments: smoke ? ['--smoke-test'] : [] },
  });
  win.setMenuBarVisibility(false); // the ☰ button opens the menu; see appMenu
  for (const event of ['maximize', 'unmaximize']) win.on(event, () => win.webContents.send('pi:event', { type: 'texture_window', maximized: event === 'maximize' }));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url).catch(error => console.error(error));
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', event => event.preventDefault());
  lockFrames(win.webContents);
  win.on('closed', () => { stopAll(); devices.closeAll(); win = undefined; });
  await win.loadFile(page);
  // Started from an app menu, the folder is / and PATH may lack where Pi is installed (~/bin, nvm, ~/.local/bin).
  let cwd = process.env.TEXTURE_CWD || process.env.INIT_CWD || process.cwd();
  if (cwd === '/' || cwd === resolve(process.execPath, '..')) cwd = homedir();
  if (app.isPackaged && process.platform !== 'win32') await loginPath();
  if (smoke) {
    await writeSmokeSession(cwd);
    await writeSmokePackage();
    await writeFile(join(app.getPath('userData'), 'smoke-run.sh'), 'echo hi\n', { mode: 0o755 });
    await writeFile(join(app.getPath('userData'), 'smoke pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  }
  setWorkspace(cwd);
  if (smoke) {
    const test = require('node:fs').readFileSync(join(__dirname, 'smoke.js'), 'utf8');
    await win.webContents.executeJavaScript(test);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Separate artifact window did not open')), 8000);
      const check = () => {
        const preview = BrowserWindow.getAllWindows().find(window => window !== win && window.getTitle() === 'Test preview');
        if (!preview || preview.webContents.isLoading()) return;
        const url = preview.webContents.getURL();
        clearTimeout(timer);
        preview.destroy();
        if (!url.startsWith('texture-artifact://preview/')) reject(Error('Separate artifact window loaded unexpected URL: ' + url));
        else resolve();
      };
      win.webContents.on('ipc-message', check);
      app.on('browser-window-created', check);
      setInterval(check, 100).unref();
    });
    console.log('Texture smoke test passed (Pi RPC + rich chat + artifact previews)');
    app.quit();
  }
}

// HTML renders run scripts, so keep every frame on its own preview page: no navigating to other pages, data: or web URLs.
function lockFrames(contents) {
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame && !event.url.startsWith('texture-artifact://preview/')) event.preventDefault();
  });
}

// The smoke test reads and opens a fixture chat in a throwaway session directory, never the user's own sessions.
async function writeSmokeSession(cwd) {
  const root = join(app.getPath('userData'), 'smoke-sessions');
  await rm(root, { recursive: true, force: true });
  process.env.PI_CODING_AGENT_SESSION_DIR = root;
  const dir = await sessionRoot(cwd);
  await mkdir(dir, { recursive: true });
  const at = new Date(Date.now() - 3_600_000).toISOString(), ms = Date.now() - 3_600_000;
  const lines = [
    { type: 'session', version: 3, id: randomUUID(), timestamp: at, cwd },
    { type: 'message', id: 'a1', parentId: null, timestamp: at, message: { role: 'user', content: 'List the files', timestamp: ms } },
    { type: 'message', id: 'a2', parentId: 'a1', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } }], api: 'x', provider: 'x', model: 'x', usage: {}, stopReason: 'toolUse', timestamp: ms } },
    { type: 'message', id: 'a3', parentId: 'a2', timestamp: at, message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', content: [{ type: 'text', text: 'main.cjs' }], isError: false, timestamp: ms } },
    { type: 'message', id: 'a4', parentId: 'a3', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Fixture reply.' }], api: 'x', provider: 'x', model: 'x', usage: {}, stopReason: 'stop', timestamp: ms } },
    { type: 'session_info', id: 'a5', parentId: 'a4', timestamp: at, name: 'Fixture chat' },
    { type: 'message', id: 'a6', parentId: 'a5', timestamp: at, message: { role: 'user', content: 'Second question', timestamp: ms } },
    { type: 'message', id: 'a7', parentId: 'a6', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Second answer.' }], api: 'x', provider: 'x', model: 'x', usage: {}, stopReason: 'stop', timestamp: ms } },
  ];
  // Costs for the Usage tab: 0.10 + 0.25 in the chat, 0.05 in a subagent run under it, and a fork that copies the
  // first costed reply (same id and time), which must not count twice.
  lines[4].message.usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } };
  lines[7].message.usage = { input: 200, output: 40, cacheRead: 500, cacheWrite: 0, cost: { total: 0.25 } };
  // Pi adds up every reply's cost for a chat's stats and fails on a reply with no cost record, so the fixture's
  // unpriced replies have one with no total (still unpriced for the Usage tab).
  for (const line of lines) if (line.message?.role === 'assistant' && !line.message.usage.cost) line.message.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: null } };
  const jsonl = list => list.map(line => JSON.stringify(line)).join('\n') + '\n';
  await writeFile(join(dir, 'fixture.jsonl'), jsonl(lines));
  const later = new Date(Date.now() - 1_800_000).toISOString();
  // A chat whose file changed last but whose last message is older: history lists it below the fixture.
  const older = new Date(Date.now() - 7_200_000).toISOString();
  await writeFile(join(dir, 'older.jsonl'), jsonl([{ ...lines[0], id: randomUUID(), timestamp: older },
    { type: 'message', id: 'o1', parentId: null, timestamp: older, message: { role: 'user', content: 'Older question', timestamp: Date.now() - 7_200_000 } },
    { type: 'session_info', id: 'o2', parentId: 'o1', timestamp: older, name: 'Older chat' }]));
  const other = await sessionRoot('/tmp/texture-smoke-other'); // another folder, so the chat history test is unaffected
  await mkdir(other, { recursive: true });
  await writeFile(join(other, 'fixture-copy.jsonl'), jsonl([{ ...lines[0], id: randomUUID(), timestamp: later, cwd: '/tmp/texture-smoke-other', parentSession: join(dir, 'fixture.jsonl') }, ...lines.slice(1, 5)]));
  await mkdir(join(dir, 'fixture', 'run-0'), { recursive: true });
  await writeFile(join(dir, 'fixture', 'run-0', 'session.jsonl'), jsonl([{ ...lines[0], id: randomUUID() },
    { type: 'message', id: 's1', parentId: null, timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Sub.' }], provider: 'x', model: 'y', usage: { input: 10, output: 5, cost: { total: 0.05 } }, stopReason: 'stop', timestamp: ms } },
    { type: 'message', id: 's2', parentId: 's1', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Unpriced.' }], provider: 'x', model: 'y', usage: { input: 10, output: 5, cost: { total: -15 } }, stopReason: 'stop', timestamp: ms } }]));
}

// The packages test installs a local fixture package into a throwaway Pi config folder, never your own.
async function writeSmokePackage() {
  await rm(smokeAgentDir(), { recursive: true, force: true });
  const root = join(app.getPath('userData'), 'smoke-package');
  await rm(root, { recursive: true, force: true });
  const files = {
    'package.json': JSON.stringify({ name: 'pi-smoke-fixture', version: '1.0.0', keywords: ['pi-package'] }),
    'extensions/hello.js': 'export default function () {}\n',
    'skills/greet/SKILL.md': '---\nname: greet\ndescription: Says hello.\n---\nSay hello.\n',
    'prompts/review.md': '---\ndescription: Review the change\n---\nReview it.\n',
    'README.md': '# Smoke fixture\n\nA package for the **smoke test**.\n',
  };
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(root, name, '..'), { recursive: true });
    await writeFile(join(root, name), text);
  }
  if (smoke) handle('smokePackageDir', () => root);
}

function pageURLFor(name) { return 'texture-artifact://preview/' + encodeURIComponent(name); }

function fail(error) { console.error(error); stopAll(); app.exit(1); }
app.whenReady().then(async () => {
  appMenu();
  // Texture itself never loads web content; refusing it here also keeps script-running renders offline.
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, callback) => callback({ cancel: true }));
  protocol.handle('texture-artifact', async request => {
    const url = new URL(request.url);
    if (url.hostname !== 'preview' || !/^\/[0-9a-f-]{36}\.html$/.test(url.pathname)) return new Response('Not found', { status: 404 });
    try {
      return new Response(await readFile(artifactPath(url.pathname.slice(1))), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    } catch { return new Response('Not found', { status: 404 }); }
  });
  await open();
  require('./sync.cjs').pruneBackups(backupsDir()).catch(() => {});
}).catch(fail);
app.on('activate', () => { if (!win) open().catch(fail); });
app.on('will-quit', () => { rm(join(app.getPath('userData'), 'artifacts'), { recursive: true, force: true }).catch(() => {}); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
