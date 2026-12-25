// Messages sent while Pi works wait here and go out in order as it finishes. Texture keeps them itself: Pi's own queue
// is text only and can only be emptied as a whole, so it can't steer, edit or remove one message, or give images back.
// Held by the backend, so they still go out when no client is connected, and every client shows the same list.
//
// A queue belongs to a saved chat (its session file) and is kept on disk until sent, so it outlives the chat's Pi.
// held: it waits for you. So it does after Stop, after a reply that failed, and when a chat is opened again; sending
// anything in the chat sets it going again.
const { randomUUID, createHash } = require('node:crypto');
const { join } = require('node:path');
const { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');

const limit = 50, keepFor = 30 * 864e5;

// A message can carry a branch (see branches.cjs): Pi then moves there first, right before the message goes out.
// dir: where queues are kept (null: only in memory). send(entry, record) writes to a chat's Pi; changed(entry) tells
// the clients; move(entry, branch) moves Pi; stuck(entry, error) says a queued message could not go out. An entry is a running chat (see startChat in backend.cjs); its busy is what clients see as working.
function createQueues({ dir, send, changed, move, stuck }) {
  const saved = new Map(); // session file -> its queue, once it has been open
  const fileOf = path => join(dir, createHash('sha256').update(path).digest('hex').slice(0, 32) + '.json');
  if (dir) try {
    for (const name of readdirSync(dir)) if (Date.now() - statSync(join(dir, name)).mtimeMs > keepFor) rmSync(join(dir, name));
  } catch {}

  function load(path) {
    if (saved.has(path)) return saved.get(path);
    const queue = { path, items: [], held: false };
    if (dir) try {
      const kept = JSON.parse(readFileSync(fileOf(path), 'utf8'));
      if (kept.path === path) queue.items = kept.items.map(({ message, images, branch }) => ({ id: randomUUID(), message, images, branch }));
    } catch {}
    saved.set(path, queue);
    return queue;
  }
  function save({ path, items }) {
    if (!dir || !path) return;
    try {
      if (!items.length) return rmSync(fileOf(path), { force: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(fileOf(path) + '.tmp', JSON.stringify({ path, items: items.map(({ message, images, branch }) => ({ message, images, branch })) }), { mode: 0o600 });
      renameSync(fileOf(path) + '.tmp', fileOf(path));
    } catch (error) { console.error('Could not keep the message queue: ' + error.message); }
  }
  function update(entry) { save(entry.queue); changed(entry); }

  // What Pi is doing. running: a turn; sending: a prompt it has not answered yet; compacting; aborting: Stop was pressed; moving: to another branch; goOn: stopping only
  // to send the next message now.
  // wake: starts Pi for what a monitor saw (see answerMonitor in backend.cjs), once Pi is free; not after Stop or a failed
  // reply (quiet), until you send something.
  const start = entry => Object.assign(entry, { queue: { path: null, items: [], held: false }, pi: { running: false, sending: null, compacting: null, aborting: null, moving: null, goOn: false, clearing: null, failed: false, wake: null, quiet: false, steering: [], followUp: [] } });
  const working = ({ pi }) => pi.running || pi.sending || pi.compacting || pi.aborting || pi.moving;
  const waiting = item => !item.state; // state: 'sent' (Pi has not answered yet) or 'steered' (in Pi's own queue)
  const drop = (entry, item) => { entry.queue.items = entry.queue.items.filter(i => i !== item); };
  // Whether the queue goes on when Pi finishes.
  const goesOn = entry => !entry.queue.held && entry.queue.items.some(waiting);

  // The chat's Pi has a session open: its queue is that session's, which waits for you if it was left there.
  function open(entry, path) {
    const old = entry.queue;
    if (!path || old.path === path) return;
    if (!old.path && !saved.has(path) && old.items.length) { old.path = path; saved.set(path, old); return save(old); }
    entry.queue = load(path);
    for (const item of entry.queue.items) item.state = item.promptId = item.text = undefined;
    entry.queue.held = entry.queue.items.length > 0;
    if (old.items.length || entry.queue.items.length) changed(entry);
  }

  const promptRecord = (id, { message, images }, streamingBehavior) => ({ type: 'prompt', id, message, ...(streamingBehavior ? { streamingBehavior } : {}),
    ...(images.length ? { images: images.map(({ type, data, mimeType }) => ({ type, data, mimeType })) } : {}) });
  // Moves Pi to the branch a message is for. Stop ends it, as writing a summary of the branch it leaves can take a while.
  async function toBranch(entry, item) {
    const { pi } = entry, moving = pi.moving = { summarize: !!item.branch.summarize, stopped: false };
    pi.goOn = false;
    changed(entry);
    try {
      await move(entry, item.branch).catch(error => { throw moving.stopped ? Error('Stopped') : error; });
      item.branch = undefined; // it is there now, should the message have to go out again
      if (moving.stopped) throw Error('Stopped');
    } finally { pi.moving = null; }
  }
  async function give(entry, item, streamingBehavior) {
    item.state = 'sent';
    if (item.branch) try { await toBranch(entry, item); } catch (error) {
      item.state = undefined;
      entry.queue.held = true;
      update(entry);
      stuck(entry, error);
      throw error;
    }
    item.promptId = randomUUID();
    item.how = streamingBehavior;
    if (!entry.pi.running && !entry.pi.sending) entry.pi.sending = item.promptId;
    changed(entry);
    try { await send(entry, promptRecord(item.promptId, item, streamingBehavior)); } catch (error) {
      item.state = undefined;
      if (entry.pi.sending === item.promptId) entry.pi.sending = null;
      entry.queue.held = true;
      changed(entry);
      throw error;
    }
  }
  // followUp: should an extension have started Pi again in the meantime, the message waits in Pi's queue.
  function next(entry) {
    const { pi } = entry;
    if (working(entry)) return;
    if (goesOn(entry)) give(entry, entry.queue.items.find(waiting), 'followUp').catch(() => {});
    else if (pi.wake && !pi.quiet) { const { wake } = pi; pi.wake = null; pi.sending = 'wake'; wake(); }
  }
  // Messages wait from the moment it is told to start Pi, so the two can't cross. started: it was told, and did.
  function wake(entry, run, started) {
    entry.pi.wake = run;
    if (entry.pi.sending === 'wake' && !started) entry.pi.sending = null;
    next(entry);
  }

  // A new message: sent if Pi is free, else queued. After Stop it goes before those that were waiting, and they follow.
  async function submit(entry, item) {
    const { queue } = entry;
    if (!working(entry)) {
      if (item.branch) try { await toBranch(entry, item); changed(entry); } catch (error) { changed(entry); setImmediate(next, entry); throw error; }
      entry.pi.sending = item.id;
      try { return await send(entry, promptRecord(item.id, item)); } catch (error) { entry.pi.sending = null; throw error; }
    }
    if (queue.items.length >= limit) throw Error('The queue is full.');
    if (queue.held) { queue.items.unshift(item); queue.held = false; } else queue.items.push(item);
    update(entry);
  }
  // Steer: into the work in progress (Pi takes it after the tool calls it is at). With Pi free, it is sent now.
  async function steer(entry, id) {
    const item = entry.queue.items.find(i => i.id === id && waiting(i));
    if (!item) return false;
    const { pi, queue } = entry;
    if (item.branch && working(entry)) { // it can't join the work: that stops, and it goes next
      queue.items = [item, ...queue.items.filter(i => i !== item)];
      queue.held = false;
      changed(entry);
      await stop(entry, true);
      return true;
    }
    if ((pi.running || pi.sending) && !pi.aborting) { await give(entry, item, 'steer'); return true; }
    queue.items = [item, ...queue.items.filter(i => i !== item)];
    queue.held = false;
    changed(entry);
    next(entry);
    return true;
  }
  // Takes a message out, whole: to remove it, or to edit it in the message box. Null when it has gone out already.
  function take(entry, id) {
    const item = entry.queue.items.find(i => i.id === id && waiting(i));
    if (!item) return null;
    drop(entry, item);
    update(entry);
    return { message: item.message, images: item.images, branch: item.branch };
  }

  // Messages steered but not read by Pi yet come back to the queue: Pi would otherwise go on with them after Stop.
  function recall(entry) {
    if (entry.pi.clearing || !entry.queue.items.some(i => i.state === 'steered')) return;
    entry.pi.clearing = randomUUID();
    send(entry, { type: 'clear_queue', id: entry.pi.clearing }).catch(() => { entry.pi.clearing = null; });
  }
  // Stop ends the work in progress; the queue stays, and waits (goOn: goes on).
  function stop(entry, goOn = false) {
    const id = randomUUID();
    entry.pi.goOn = goOn;
    if (entry.pi.moving) entry.pi.moving.stopped = true;
    if (!goOn && entry.queue.items.length && !entry.queue.held) { entry.queue.held = true; changed(entry); }
    recall(entry);
    entry.pi.aborting = id;
    return send(entry, { type: 'abort', id }).catch(error => { entry.pi.aborting = null; throw error; });
  }
  function compacting(entry, id) { entry.pi.compacting = id; }

  // Follows what Pi says. Returns true for an agent_settled after which the queue goes on, so the chat is still busy.
  function track(entry, record) {
    const { pi, queue } = entry;
    switch (record.type) {
      case 'agent_start': pi.running = true; pi.failed = false; if (pi.sending === 'wake') pi.sending = null; break;
      case 'message_start': {
        // One Pi was just reading as Stop took its queue back: it went out after all.
        const text = record.message?.role === 'user' && textOf(record.message.content);
        const item = text && queue.items.find(i => i.recalled && waiting(i) && text.startsWith(i.recalled));
        if (item) { drop(entry, item); update(entry); }
        break;
      }
      case 'message_end':
        if (record.message?.role === 'assistant') pi.failed = record.message.stopReason === 'error' ? 'error' : record.message.stopReason === 'aborted' ? 'aborted' : false;
        break;
      case 'queue_update': {
        pi.steering = record.steering ?? []; pi.followUp = record.followUp ?? [];
        if (pi.clearing) break; // the answer to clear_queue says which were still there
        const left = [...pi.steering, ...pi.followUp];
        const gone = queue.items.filter(i => i.state === 'steered' && !takeFrom(left, i.text));
        if (gone.length) { for (const item of gone) drop(entry, item); update(entry); }
        break;
      }
      case 'compaction_start': if (!pi.running) pi.compacting ??= 'auto'; break;
      case 'compaction_end': if (pi.compacting === 'auto') { pi.compacting = null; setImmediate(next, entry); } break;
      case 'agent_settled': {
        pi.running = false;
        pi.quiet = !!(record.aborted || pi.failed || pi.aborting);
        const stopped = (record.aborted || pi.failed === 'aborted') && !pi.aborting;
        if ((stopped || pi.failed === 'error') && queue.items.length && !queue.held && !pi.goOn) { queue.held = true; changed(entry); }
        pi.goOn = false;
        if (queue.held) recall(entry);
        setImmediate(next, entry); // once the clients have this event
        return goesOn(entry);
      }
      case 'response': answered(entry, record); break;
    }
    return false;
  }
  function answered(entry, record) {
    const { pi, queue } = entry;
    if (record.id === pi.compacting) pi.compacting = null;
    else if (record.id === pi.aborting) pi.aborting = pi.sending = null;
    else if (record.id === pi.clearing) {
      pi.clearing = null;
      if (!record.success) return;
      const left = [...record.data?.steering ?? [], ...record.data?.followUp ?? []];
      for (const item of queue.items.filter(i => i.state === 'steered')) {
        if (takeFrom(left, item.text)) Object.assign(item, { state: undefined, recalled: item.text }); else drop(entry, item);
      }
      update(entry);
    } else if (record.command === 'prompt') {
      const item = queue.items.find(i => i.state === 'sent' && i.promptId === record.id);
      const mine = pi.sending === record.id;
      if (!item && !mine) return;
      if (mine) pi.sending = null;
      const went = !record.success ? 'failed' : record.data?.disposition ?? (mine ? 'started' : 'queued');
      const wasHeld = queue.held;
      if (went === 'started') { pi.running = true; if (!pi.aborting) queue.held = false; }
      if (went === 'failed') queue.held = queue.items.length > 0;
      if (item) {
        if (went === 'failed') item.state = undefined;
        else if (went === 'queued') {
          Object.assign(item, { state: 'steered', text: (item.how === 'steer' ? pi.steering : pi.followUp).at(-1) ?? item.message });
          if (pi.aborting || queue.held) recall(entry); // Stop came first
        } else drop(entry, item);
        update(entry);
      } else if (queue.held !== wasHeld) changed(entry);
    } else return;
    setImmediate(next, entry);
  }
  // Whether a chat that is not running a turn still has something to do.
  const pending = entry => !!(entry.pi.sending || entry.pi.moving || goesOn(entry));

  // What clients show: each message's start, not its images.
  const view = ({ queue, pi }) => ({ held: queue.held, ...(pi.moving?.summarize ? { summing: true } : {}), items: queue.items.map(i => ({ id: i.id, ...(i.branch ? { branch: true } : {}), text: i.message.slice(0, 1000), images: i.images.length, going: !waiting(i) })) });

  return { start, wake, open, submit, steer, take, stop, compacting, track, pending, view };
}

const textOf = content => typeof content === 'string' ? content : (content ?? []).filter(b => b.type === 'text').map(b => b.text).join('');
// Takes one text out of a list; false when it is not there.
function takeFrom(list, text) {
  const at = list.indexOf(text);
  if (at >= 0) list.splice(at, 1);
  return at >= 0;
}

module.exports = { createQueues };
