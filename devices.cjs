// Devices the desktop app runs chats on: this computer, and any number of Texture servers (server.cjs). Each server
// has a name, an address and an access key (encrypted by the system keyring), and one connection the app keeps open,
// reconnecting when it drops, so that chats running there show in the main window like local ones.
//
// Links: a project folder on this computer that was moved to a server remembers its folder there and the files both
// sides had after the last move (see sync.cjs), and which device each of its chats is on now.
const { randomUUID } = require('node:crypto');
const { hostname } = require('node:os');
const { readFile, writeFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const WebSocket = require('ws');

const wsURL = url => url.replace(/^http/, 'ws').replace(/\/+$/, '') + '/ws';
async function readJSON(path, fallback) { try { return JSON.parse(await readFile(path, 'utf8')); } catch { return fallback; } }

// One server connection. Calls made while it reconnects wait for it (up to 20 s); events it missed while away are
// replayed by the server, or, when too much was missed, onEvent gets texture_resync.
// A connection can be dead without closing (the device slept, or changed networks): check() asks the server for a
// sign of life when there is doubt, and makes a new connection if none comes.
function connection(device, { onEvent, onStatus }) {
  let ws, seq = 0, clientId = randomUUID(), welcomed = false, everConnected = false, retry = 0, timer, closed = false, nextId = 1;
  let status = 'connecting', problem = '', workspace;
  const pending = new Map(), waiting = new Set();
  let started = 0, heard = 0, checking = null, bigUntil = 0;
  const setStatus = (next, why = '') => { if (next !== status || why !== problem) { status = next; problem = why; onStatus(); } };
  function connect() {
    clearTimeout(timer);
    if (closed) return;
    const old = ws;
    const socket = ws = new WebSocket(wsURL(device.url), { maxPayload: 64 * 1024 * 1024, handshakeTimeout: 10_000 });
    old?.terminate(); // an attempt this one replaces
    started = Date.now();
    let denied = false, refused = '', tcp;
    const alive = () => { heard = Date.now(); };
    socket.on('upgrade', response => { tcp = response.socket; });
    socket.on('ping', alive);
    socket.on('pong', () => { alive(); if (ws === socket && checking) { clearTimeout(checking.timer); checking = null; if (welcomed) flush(); } });
    socket.bytes = () => tcp?.bytesRead ?? 0;
    // Something in front of the server answered instead of it: say what, rather than only that it can't be reached.
    socket.on('unexpected-response', (req, res) => {
      const host = (() => { try { return new URL(device.url).host; } catch { return device.name; } })();
      refused = res.headers['cf-mitigated'] === 'challenge'
        ? 'Cloudflare’s bot check is blocking Texture at ' + host + '. In Cloudflare, turn off Bot Fight Mode or add a rule that skips the bot check for this address.'
        : res.headers.server === 'cloudflare' && res.statusCode === 403
          ? 'Cloudflare refused Texture’s connection to ' + host + ' (403). Check its security rules for this address.'
          : host + ' answered ' + res.statusCode + ' instead of connecting. Is Texture’s server behind that address?';
      res.resume();
      socket.terminate();
    });
    socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', key: device.key, clientId, since: everConnected ? seq : undefined, workspace })));
    socket.on('message', data => {
      let message;
      if (ws !== socket) return;
      alive();
      try { message = JSON.parse(data); } catch { return; }
      if (message.type === 'denied') { denied = true; return; }
      if (message.type === 'welcome') {
        welcomed = true; retry = 0; clientId = message.clientId;
        const was = everConnected;
        everConnected = true;
        setStatus('online');
        if (message.resumed) for (const event of message.events) deliver(event);
        else { seq = message.seq; if (was) onEvent({ type: 'texture_resync' }); }
        flush();
        return;
      }
      if (message.type === 'event') return deliver(message.record);
      if (message.type === 'result') {
        const call = pending.get(message.id);
        if (!call) return;
        pending.delete(message.id);
        message.error != null ? call.reject(Error(message.error)) : call.resolve(message.result);
      }
    });
    socket.on('error', () => {});
    socket.on('close', code => {
      if (ws !== socket) return;
      welcomed = false;
      clearTimeout(checking?.timer); checking = null;
      for (const call of pending.values()) call.reject(Error('Lost the connection to ' + device.name));
      pending.clear();
      if (closed) return;
      if (denied || code === 4003) return setStatus('denied', device.name + ' refused the access key. Change it in the device settings.');
      if (socket.dead) { setStatus('connecting'); return connect(); }
      setStatus('offline', refused || 'Can’t reach ' + device.name + '.');
      timer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** retry++));
    });
  }
  function flush() { for (const send of [...waiting]) send(); }
  // hold: calls wait for the answer rather than go into a connection that may be dead.
  function check(limit, hold = false) {
    const socket = ws;
    if (!welcomed || socket.readyState !== 1 || checking && (checking.hold || !hold)) return;
    clearTimeout(checking?.timer);
    const mine = checking = { hold }, bytes = socket.bytes();
    socket.ping();
    limit = Math.max(limit, bigUntil - Date.now()); // something big on its way holds the answer up
    const due = Date.now() + limit;
    mine.timer = setTimeout(() => {
      if (checking !== mine || ws !== socket) return;
      // Something big is coming in, or this device slept meanwhile: ask again.
      if (socket.bytes() !== bytes || Date.now() - due > 2000) { checking = null; return check(limit, hold); }
      socket.dead = true;
      socket.terminate();
    }, limit);
    mine.timer.unref?.();
  }
  // The server pings every 30 s, so a longer silence is a sign.
  const watch = setInterval(() => { if (Date.now() - heard > 35_000) check(10_000); }, 15_000);
  watch.unref?.();
  function deliver(record) {
    if (record.seq) seq = Math.max(seq, record.seq);
    if (record.type === 'texture_workspace') workspace = record.cwd;
    onEvent(record);
  }
  function call(method, ...args) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(Error(device.name + ' was removed.'));
      if (status === 'denied') return reject(Error(problem));
      const send = () => {
        waiting.delete(send); clearTimeout(send.timer);
        const id = nextId++;
        pending.set(id, { resolve, reject });
        const text = JSON.stringify({ id, method, args });
        if (text.length > 200_000) bigUntil = Date.now() + 60_000;
        ws.send(text);
        check(12_000);
      };
      if (Date.now() - heard > 35_000) check(3000, true);
      if (welcomed && ws?.readyState === 1 && !checking?.hold) return send();
      send.timer = setTimeout(() => { waiting.delete(send); reject(Error('Can’t reach ' + device.name + '.')); }, 20_000);
      waiting.add(send);
    });
  }
  connect();
  return {
    call,
    get status() { return status; },
    get problem() { return problem; },
    get workspace() { return workspace; },
    // After the device wakes up or comes back online: see whether the connection still works, or try now rather than
    // when the backoff says.
    wake() {
      if (closed || status === 'denied') return;
      if (welcomed) return check(3000, true);
      if (ws.readyState === 0 && Date.now() - started < 1500) return; // only just begun
      retry = 0;
      connect();
    },
    close() { closed = true; clearTimeout(timer); clearInterval(watch); clearTimeout(checking?.timer); ws?.close(); for (const send of waiting) send.timer && clearTimeout(send.timer); },
  };
}

// file: devices.json; legacy: the single server.json from before; safeStorage: Electron's keyring (or a stand-in
// that says it has none, and keys are kept as they are); localName: this device's name at first (its host name).
function createDevices({ file, linksFile, legacy, safeStorage, localName, onEvent, onChange }) {
  let data, links;
  const open = new Map(); // server id -> connection
  const changed = () => onChange?.();

  async function encrypt(key) {
    return await safeStorage.isAsyncEncryptionAvailable()
      ? { key: (await safeStorage.encryptStringAsync(key)).toString('base64') } : { plain: key };
  }
  async function keyOf(server) {
    return server.plain ?? (await safeStorage.decryptStringAsync(Buffer.from(server.key, 'base64'))).result;
  }
  const save = () => writeFile(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  const saveLinks = () => writeFile(linksFile, JSON.stringify(links), { mode: 0o600 });

  async function start(server) {
    open.get(server.id)?.close();
    let key;
    try { key = await keyOf(server); } catch { return; }
    open.set(server.id, connection({ name: server.name, url: server.url, key }, {
      onEvent: record => onEvent(server.id, record),
      onStatus: changed,
    }));
  }

  async function load() {
    data = await readJSON(file, null);
    if (!data) {
      data = { local: { name: localName ?? hostname() }, servers: [] };
      const old = legacy && await readJSON(legacy, null);
      if (old?.url) data.servers.push({ id: randomUUID(), name: new URL(old.url).hostname, url: old.url, ...(old.plain ? { plain: old.plain } : { key: old.key }) });
      await save();
    }
    // An id for this computer, so the servers it sends its usage to keep one copy per computer (see putUsage).
    if (!data.local.id) { data.local.id = randomUUID(); await save(); }
    links = await readJSON(linksFile, {});
    // Links from before several servers: { remote, base } for the one server.
    for (const [local, link] of Object.entries(links)) {
      if (link.remote) links[local] = data.servers[0] ? { devices: { [data.servers[0].id]: { remote: link.remote, base: link.base } }, chats: {} } : { devices: {}, chats: {} };
    }
    for (const server of data.servers) start(server);
  }

  const find = id => data.servers.find(s => s.id === id);
  function list() {
    return [
      { id: 'local', kind: 'local', name: data.local.name, status: 'online' },
      ...data.servers.map(s => ({ id: s.id, kind: 'server', name: s.name, url: s.url, status: open.get(s.id)?.status ?? 'offline', problem: open.get(s.id)?.problem ?? '' })),
    ];
  }

  // Adds (id null) or changes a device. A server's address and key are checked by connecting before they are kept.
  async function put(id, { name, url, key } = {}, check) {
    name = typeof name === 'string' ? name.trim() : '';
    if (!name || name.length > 60) throw Error('Give the device a name (up to 60 characters).');
    if (id === 'local') { data.local.name = name; await save(); changed(); return list()[0]; }
    const existing = id ? find(id) : null;
    if (id && !existing) throw Error('Unknown device');
    if (data.servers.some(s => s.id !== id && s.name.toLowerCase() === name.toLowerCase()) || name.toLowerCase() === data.local.name.toLowerCase()) throw Error('Another device already has that name.');
    let origin = existing?.url;
    if (typeof url === 'string' && url.trim()) {
      try { origin = new URL(url.trim()).origin; } catch { throw Error('That is not a web address.'); }
      if (!/^https?:/.test(origin)) throw Error('The address should start with https://');
    }
    if (!origin) throw Error('Enter the server’s address.');
    key = typeof key === 'string' ? key.trim() : '';
    if (key && (key.length < 24 || key.length > 500)) throw Error('That access key is too short. Copy it from the server’s log.');
    if (!existing && !key) throw Error('Enter the server’s access key.');
    const usedKey = key || await keyOf(existing);
    if (!existing || origin !== existing.url || key) await check(origin, usedKey);
    const server = { id: existing?.id ?? randomUUID(), name, url: origin, ...(key ? await encrypt(key) : existing.plain ? { plain: existing.plain } : { key: existing.key }) };
    data.servers = existing ? data.servers.map(s => s.id === id ? server : s) : [...data.servers, server];
    await save();
    await start(server);
    changed();
    return list().find(d => d.id === server.id);
  }
  async function remove(id) {
    if (!find(id)) throw Error('Unknown device');
    open.get(id)?.close(); open.delete(id);
    data.servers = data.servers.filter(s => s.id !== id);
    for (const link of Object.values(links)) {
      delete link.devices[id];
      if (link.owner === id) link.owner = 'local'; // its copy is gone: this computer's is the one left
      for (const [name, at] of Object.entries(link.chats)) if (at === id) delete link.chats[name];
    }
    await save(); await saveLinks();
    changed();
  }
  function conn(id) {
    const c = open.get(id);
    if (!c) throw Error('Unknown device');
    return c;
  }
  async function credentials(id) {
    const server = find(id);
    if (!server) throw Error('Unknown device');
    return { name: server.name, url: server.url, key: await keyOf(server) };
  }
  const linkOf = local => links[local] ??= { devices: {}, chats: {} };
  // Where a project is worked on: 'local' or a server's id. Links from before ownership have none: the server the
  // folder's chats were moved to, if any.
  function ownerOf(local) {
    const link = links?.[local];
    if (!link) return 'local';
    const known = id => id === 'local' || (!!find(id) && !!link.devices[id]);
    if (link.owner && known(link.owner)) return link.owner;
    return Object.values(link.chats).find(id => id !== 'local' && known(id)) ?? 'local';
  }

  return {
    load, list, put, remove, conn, credentials,
    ids: () => data.servers.map(s => s.id),
    online: () => data.servers.map(s => s.id).filter(id => open.get(id)?.status === 'online'),
    me: () => ({ id: data.local.id, name: data.local.name }),
    name: id => id === 'local' ? data.local.name : find(id)?.name ?? 'the server',
    link: local => links[local] ?? { devices: {}, chats: {} },
    setLink: async (local, id, value) => { linkOf(local).devices[id] = value; await saveLinks(); },
    placeChat: async (local, name, id) => { linkOf(local).chats[name] = id; await saveLinks(); },
    ownerOf,
    // (A path not in its normal form, such as one ending in /, is a leftover: Texture always links normal ones.)
    linkedFolders: () => Object.keys(links ?? {}).filter(local => resolve(local) === local && Object.keys(links[local].devices).length),
    setOwner: async (local, id) => { linkOf(local).owner = id; await saveLinks(); },
    // Whether a server knows this computer has the project now (it may have been out of reach when it moved here).
    setReleased: async (local, id, released) => { const link = linkOf(local).devices[id]; if (link) { link.released = released; await saveLinks(); } },
    wakeAll: () => { for (const c of open.values()) c.wake(); },
    closeAll: () => { for (const c of open.values()) c.close(); },
  };
}

module.exports = { createDevices };
