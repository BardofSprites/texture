// The desktop app's side of moving projects to the Texture server and back: the project's files (sync.cjs), its
// chats and the right to work on it. The servers' addresses and keys are kept by devices.cjs.
const { randomUUID } = require('node:crypto');
const { basename, join } = require('node:path');
const { mkdir } = require('node:fs/promises');
const WebSocket = require('ws');
const sync = require('./sync.cjs');

// One connection to the server for the length of a handoff.
function connect(url, key) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url.replace(/^http/, 'ws').replace(/\/+$/, '') + '/ws', { maxPayload: 64 * 1024 * 1024 });
    const results = new Map();
    let nextId = 1, welcomed = false;
    const timer = setTimeout(() => { ws.terminate(); reject(Error('The server did not answer.')); }, 15_000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', key, clientId: randomUUID() })));
    ws.on('message', data => {
      const m = JSON.parse(data);
      if (m.type === 'denied') { clearTimeout(timer); reject(Error('The server refused the access key.')); }
      if (m.type === 'welcome') {
        welcomed = true; clearTimeout(timer);
        resolve({
          call: (method, ...args) => new Promise((ok, fail) => {
            const id = nextId++;
            results.set(id, r => r.error != null ? fail(Error(r.error)) : ok(r.result));
            ws.send(JSON.stringify({ id, method, args }));
          }),
          close: () => ws.close(),
        });
      }
      if (m.type === 'result') { results.get(m.id)?.(m); results.delete(m.id); }
    });
    ws.on('error', error => { clearTimeout(timer); if (!welcomed) reject(Error('Could not reach the server: ' + error.message)); });
    ws.on('close', () => { for (const done of results.values()) done({ error: 'Lost the connection to the server' }); results.clear(); });
  });
}


// Moves a project, all its chats and the right to work on it, in one direction. Only one side works on a project at a
// time: moving down, the server stops taking changes to it first; moving up, it takes them again once all is there.
//   server:     { url, key }
//   link:       { local, remote, base } for this project (base from the last handoff, or null)
//   direction:  'up' (laptop → server) or 'down'
//   session:    the chat in front, to say where it is after the move: up: its local file; down: the server's; or null
//   holder:     moving down: this computer's name, which the server shows for the project meanwhile
//   decide(conflicts): resolves 'from' (take the moving side's version), 'to' (keep the other side's) or null (cancel)
//   localSessions(dir): the laptop's session folder for a project folder
//   backups:    where the laptop keeps what a handoff down replaces
//   progress(text)
async function handoff({ server, link, direction, session, holder, decide, localSessions, backups, progress = () => {} }) {
  const conn = await connect(server.url, server.key);
  const up = direction === 'up';
  let released = false;
  try {
    const handoffId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
    if (!up && await conn.call('syncManifest', link.remote) != null) { await conn.call('releaseProject', link.remote, holder); released = true; }
    progress('Comparing files…');
    const [local, remote] = await Promise.all([sync.manifest(link.local), conn.call('syncManifest', link.remote)]);
    const from = up ? local : remote ?? {}, to = up ? remote ?? {} : local;
    const { copy, remove, conflicts } = sync.plan(from, to, link.base);
    if (conflicts.length) {
      progress('Changed in both places: choose which to keep…');
      const choice = await decide(conflicts);
      if (!choice) { if (released) await conn.call('claimProject', link.remote).catch(() => {}); return null; }
      if (choice === 'from') copy.push(...conflicts.filter(p => from[p])), remove.push(...conflicts.filter(p => !from[p]));
    }
    const write = up
      ? batch => conn.call('syncApply', link.remote, handoffId, batch)
      : batch => sync.applyBatch(link.local, join(backups, handoffId), batch);
    const read = up ? paths => sync.readBatch(link.local, paths) : paths => conn.call('syncRead', link.remote, paths);
    const sizes = Object.fromEntries(copy.map(p => [p, from[p].size]));
    let done = 0;
    for (const paths of sync.batches(copy, sizes)) {
      progress('Copying files… ' + done + ' of ' + copy.length);
      await write({ files: await read(paths) });
      done += paths.length;
    }
    if (remove.length) await write({ remove });

    // The project's chats: each one that differs is copied, its folder paths rewritten for the other side.
    progress('Comparing chats…');
    const localDir = await localSessions(link.local);
    const [mine, theirs] = await Promise.all([sync.sessionManifest(localDir, link.local), conn.call('sessionsManifest', link.remote)]);
    const chatsFrom = up ? mine : theirs.files, chatsTo = up ? theirs.files : mine;
    const changed = Object.keys(chatsFrom).filter(p => chatsTo[p]?.hash !== chatsFrom[p].hash);
    const readChats = up ? paths => sync.readSessions(localDir, link.local, paths) : paths => conn.call('sessionsRead', link.remote, paths);
    const writeChats = up ? files => conn.call('sessionsWrite', link.remote, handoffId, files)
      : async files => { await mkdir(localDir, { recursive: true }); await sync.writeSessions(localDir, link.local, join(backups, handoffId, '.sessions'), files); };
    done = 0;
    for (const paths of sync.batches(changed, Object.fromEntries(changed.map(p => [p, chatsFrom[p].size])))) {
      progress('Copying chats… ' + done + ' of ' + changed.length);
      await writeChats(await readChats(paths));
      done += paths.length;
    }
    if (up) await conn.call('claimProject', link.remote);
    else await conn.call('setFolder', link.remote);
    const moved = session ? join(up ? theirs.root : localDir, basename(session)) : null;
    // The base for next time is the moving side as it is now. Anything the other side kept that differs from it (its
    // own changes, or its version of a conflict you chose to keep) then counts as that side's change, and moves next time.
    const base = up ? await sync.manifest(link.local) : await conn.call('syncManifest', link.remote) ?? {};
    released = false;
    return { session: moved, base, copied: copy.length, removed: remove.length, conflicts: conflicts.length, chats: changed.length };
  } catch (error) {
    // Moving down failed part way: the server keeps the project, as it had it.
    if (released) await conn.call('claimProject', link.remote).catch(() => {});
    throw error;
  } finally { conn.close(); }
}

module.exports = { connect, handoff };
