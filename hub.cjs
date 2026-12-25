// The hub: the part of Texture that knows your devices (devices.cjs) and moves projects between them (handoff.cjs).
// On the desktop it runs in the app (main.cjs), with this computer as 'local'. On a phone running its own server
// ("Run on this phone"), the phone's server runs it (server.cjs with TEXTURE_HUB=1), with the phone as 'local', so
// the phone gets the same device picker, shared sidebar and moving chats.
//
// createHub is one per process (one device list); handlersFor gives one page's calls, for its folder (client).
const { basename, dirname, isAbsolute, join, resolve } = require('node:path');
const { homedir } = require('node:os');
const { mkdir, readdir, readFile, stat } = require('node:fs/promises');
const handoffs = require('./handoff.cjs');
const pisetup = require('./pisetup.cjs');
const { received } = require('./files.cjs');

// What a page may ask a server for: the chat calls, and reading its chats for this folder.
const deviceMethods = new Set(['openChat', 'adoptChat', 'closeChat', 'running', 'attachChat', 'prompt', 'queue', 'stopMonitor', 'branches', 'branchMessages', 'nameBranch', 'goToBranch', 'abort', 'rpc', 'reply', 'readTranscript', 'saveDefaults', 'replyLimit', 'setReplyLimit', 'chatSettings', 'setChatSettings', 'searchSessions',
  // The Packages tab, switched to a server: its own Pi packages.
  'packages', 'togglePackageResources', 'packageReadme', 'installPackage', 'removePackage', 'packageUpdates', 'updatePackage', 'updatePackages',
  'connectors', 'connectorStates', 'addConnector', 'connectorKey', 'connectorConfig', 'editConnector', 'toggleConnectors', 'removeConnector', 'connectorLogin', 'connectorLogout',
  // Signing in to model providers on a server.
  'loginProviders', 'login', 'loginAnswer', 'loginCancel', 'logout',
  // Scheduled tasks on a server.
  'tasks', 'saveTask', 'switchTask', 'runTask', 'deleteTask', 'tasksSeen', 'taskFolders', 'taskModels',
  // Files its chats made (files.cjs): only of known types, inside the open project.
  'fileInfo', 'fileData']);

// devices: createDevices(); ready: its load(); backend: createBackend(). projects: where a server's own projects get
// their folder here.
function createHub({ devices, ready, backend, projects }) {
  let moving = false;

  // Projects a server has of its own, never moved there from here. Their chats are listed too, each under the folder
  // it would have here; that folder is made, and linked to the server's, once you open or move the project (adopt).
  const offered = new Map(); // folder here -> { id, remote }
  async function offer(id, remote) {
    const slug = text => text.replace(/[^\w.-]+/g, '-').replace(/^[.-]+/, '');
    const name = slug(basename(remote)) || 'project', other = name + '-' + (slug(devices.name(id)).toLowerCase() || 'server');
    for (let n = 0; ; n++) {
      const local = join(projects, n === 0 ? name : n === 1 ? other : other + '-' + n);
      // Never a folder with something in it, or one that is linked: it isn't this project.
      const files = await readdir(local).catch(err => err.code === 'ENOENT' ? [] : null);
      for (const [had, o] of offered) if (o.id === id && o.remote === remote) return had;
      if (offered.has(local) || devices.linkedFolders().includes(local) || !files || files.length) continue;
      offered.set(local, { id, remote });
      return local;
    }
  }
  async function adopt(local) {
    const o = offered.get(local);
    if (!o) return;
    if (!devices.ids().includes(o.id)) { offered.delete(local); throw Error('That device was removed.'); }
    const conn = devices.conn(o.id);
    await conn.call('setFolder', o.remote);
    const holder = await conn.call('projectHolder');
    if (holder) throw Error('This project is on ' + holder + ' now. Move it to ' + devices.name(o.id) + ' from there first.');
    await mkdir(local, { recursive: true });
    await devices.setLink(local, o.id, { remote: o.remote, base: null });
    await devices.setOwner(local, o.id);
    offered.delete(local);
  }
  const { sessionRoot } = backend;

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

  // client: the page's backend client (its folder). setWorkspace switches it. decide(conflicts, movingSide,
  // otherSide) asks which side's files to keep: 'from', 'to' or null to cancel. progress(text) shows a handoff's
  // steps (null when done). backups: where replaced files go; setupBackups(): a folder for a pulled Pi setup's.
  function handlersFor(client, { setWorkspace = cwd => client.setWorkspace(cwd), decide, progress, backups, setupBackups }) {
    // The server's folder for this one, which its connection is switched to before listing or opening its chats there.
    async function serverFolder(id) {
      const link = devices.link(client.workspace).devices[id];
      if (!link) return null;
      const conn = devices.conn(id);
      if (conn.workspace !== link.remote) await conn.call('setFolder', link.remote);
      return link.remote;
    }
    async function deviceFile(id, target) {
      await ready;
      await serverFolder(id);
      return received(await devices.conn(id).call('fileData', target));
    }
    return {
      // Paths in a chat on a server name its copy of this folder there: they link to the same files here.
      resolvePaths: async tokens => {
        if (!Array.isArray(tokens)) throw Error('Invalid paths');
        await ready;
        const remotes = Object.values(devices.link(client.workspace).devices).map(l => l.remote);
        const here = token => { const r = remotes.find(r => token === r || token.startsWith(r + '/')); return r ? client.workspace + token.slice(r.length) : token; };
        const mapped = tokens.map(t => typeof t === 'string' ? here(t) : t);
        const found = await client.handlers.resolvePaths(mapped);
        return Object.fromEntries(tokens.map((t, i) => [t, found[mapped[i]]]).filter(([, path]) => path));
      },
      devices: async () => { await ready; return devices.list(); },
      putDevice: async (id, fields) => {
        await ready;
        return devices.put(id, fields, async (url, key) => (await handoffs.connect(url, key)).close());
      },
      removeDevice: async id => { await ready; return devices.remove(id); },
      deviceCall: async (id, method, args) => {
        await ready;
        if (!deviceMethods.has(method) || !Array.isArray(args)) throw Error('Unknown request');
        if (['openChat', 'fileInfo', 'fileData'].includes(method)) await serverFolder(id); // its Pi starts in the server's copy of this folder, and its files are there
        return devices.conn(id).call(method, ...args);
      },
      // A file a chat on a server made: previewed here from a copy, and (for a phone's own server) downloaded from one.
      deviceFilePreview: async (id, target, source, page) => backend.files.writePreview(await deviceFile(id, target), source, page),
      deviceFileTicket: async (id, target) => backend.files.ticket(await deviceFile(id, target)),
      // The chats of this folder on each server it was moved to, and where each chat moved last. A chat that was moved
      // has a copy on both sides; the history shows the one on the device it is on now.
      deviceSessions: async () => {
        await ready;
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
              const conn = devices.conn(id);
              // folderSessions reads only inside the server's projects folder. A project of its own from elsewhere
              // there (or that folder itself) is found in its general list.
              const list = () => conn.call('folderSessions', remote).catch(async () => (await conn.call('sessions')).filter(s => (s.cwd ?? conn.workspace) === remote));
              try { return { device: id, cwd, folder: folderName(cwd), sessions: await list(), running: [] }; }
              catch { return null; }
            });
        });
        const known = [...lists, ...await Promise.all(others)].filter(Boolean);
        // The servers' own projects. (Asked after the lists above, which put each connection in this folder's copy.)
        const own = await Promise.all(devices.online().map(async id => {
          try {
            const conn = devices.conn(id);
            if (!conn.workspace) await conn.call('setFolder', (await conn.call('syncInfo')).projects); // just connected
            const [sessions, running] = await Promise.all([conn.call('sessions'), conn.call('running')]);
            const linked = new Set(devices.linkedFolders().map(cwd => devices.link(cwd).devices[id]?.remote));
            const folders = new Map();
            for (const s of sessions) {
              const remote = s.cwd ?? conn.workspace;
              if (!remote || s.held || linked.has(remote)) continue;
              if (!folders.has(remote)) folders.set(remote, []);
              folders.get(remote).push(s);
            }
            const found = [];
            for (const [remote, list] of folders) {
              const cwd = await offer(id, remote);
              owners[cwd] = id;
              found.push({ device: id, cwd, folder: folderName(cwd), offered: true, sessions: list, running });
            }
            return found;
          } catch { return []; }
        }));
        return { lists: [...known, ...own.flat()], owner, ownerName: devices.name(owner), owners };
      },
      // Switching to one of your folders that is linked to a server, for opening its chats there or starting one.
      openLinkedFolder: async cwd => {
        await ready;
        if (typeof cwd === 'string') await adopt(cwd);
        if (typeof cwd !== 'string' || !devices.linkedFolders().includes(cwd)) throw Error('Unknown folder');
        if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw Error('This folder no longer exists: ' + cwd);
        if (cwd !== client.workspace) setWorkspace(cwd);
      },
      // Who has this folder now, for the page: 'local' or a server's id.
      projectOwner: async () => { await ready; const owner = devices.ownerOf(client.workspace); return { owner, name: devices.name(owner) }; },
      // The server that has this folder can't be reached: work on it here anyway. What changed there since it last moved
      // comes back as a conflict, or as chats that replace this device's (kept in a backup), when the project next moves.
      takeOverProject: async () => {
        await ready;
        const local = client.workspace, owner = devices.ownerOf(local);
        if (owner === 'local') return;
        await devices.setOwner(local, 'local');
        await devices.setReleased(local, owner, false);
        // The server learns it when it can be reached again (see deviceSessions); this doesn't wait for it.
        devices.conn(owner).call('releaseProject', devices.link(local).devices[owner].remote, devices.name('local'))
          .then(() => devices.setReleased(local, owner, true), () => {});
      },
      deviceFolder: async id => { await ready; return serverFolder(id); },
      // A file outside the project, attached to a chat on a server: copied there first.
      deviceUpload: async (id, path) => {
        await ready;
        if (typeof path !== 'string' || !isAbsolute(path)) throw Error('Invalid path');
        const info = await stat(path);
        if (!info.isFile() || info.size > 25 * 1024 * 1024) throw Error(basename(path) + ' is too big to send to ' + devices.name(id) + ' (25 MB at most).');
        return devices.conn(id).call('upload', basename(path), (await readFile(path)).toString('base64'));
      },
      // Copies this device's Pi setup (packages, extensions, skills, prompts, settings) to a server, which then installs
      // the packages. Sign-ins and API keys go only when you ask.
      copyPiSetup: async (id, { includeAuth = false } = {}) => {
        await ready;
        const setup = await pisetup.gather({ includeAuth: includeAuth === true });
        const result = await devices.conn(id).call('applyPiSetup', { files: setup.files });
        return { ...result, left: setup.left };
      },
      // The other way: a server's Pi setup copied here, which then installs the packages it lists.
      pullPiSetup: async (id, { includeAuth = false } = {}) => {
        await ready;
        const setup = await devices.conn(id).call('readPiSetup', { includeAuth: includeAuth === true }).catch(err => {
          if (/Unknown request/.test(err?.message)) throw Error(devices.name(id) + ' runs an older Texture server: update it to copy its setup here.');
          throw err;
        });
        const result = await pisetup.apply({ files: setup.files }, setupBackups());
        return { ...result, left: setup.left };
      },
      // Moves a folder (its files, all its chats, and the right to work on it) from the device that has it to another one;
      // server to server goes through here. The folder is the open one, or folder: another of yours (from its heading in
      // the sidebar). sessionFile is the chat in front: resolves where it is after the move ({ session }), or null if you
      // cancelled.
      moveChat: async ({ sessionFile, to, folder } = {}) => {
        await ready;
        if (moving) throw Error('A project is already moving.');
        const elsewhere = folder != null && folder !== client.workspace;
        if (elsewhere && (typeof folder !== 'string' || !isAbsolute(folder) || resolve(folder) !== folder || sessionFile != null)) throw Error('Unknown folder');
        if (elsewhere) await adopt(folder);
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
              decide: conflicts => decide(conflicts, devices.name(from), devices.name('local')), localSessions: sessionRoot, backups,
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
              decide: conflicts => decide(conflicts, devices.name('local'), server.name), localSessions: sessionRoot, backups,
            });
            if (!result) return null;
            await devices.setLink(local, to, { remote: link.remote, base: result.base });
            await devices.setOwner(local, to);
            session = result.session; chats += result.chats;
            if (!elsewhere) await serverFolder(to);
          }
          return { session, chats };
        } finally { moving = false; progress(null); }
      },
    };
  }
  return { handlersFor };
}

module.exports = { createHub, deviceMethods };
