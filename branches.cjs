// The branches of a chat. Pi keeps every version of a chat in one session: a tree of entries, each with its parent, and a
// place in it (the leaf) where the next message goes. This reads the tree from a chat's Pi and boils it down to your
// messages, which is all clients need to show versions and the overview; pi/branches.mjs does the moving.
const { randomUUID } = require('node:crypto');
const { isAbsolute, relative } = require('node:path');

const textOf = content => typeof content === 'string' ? content : (content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n\n');
const shown = new Set(['user', 'assistant', 'toolResult']);

// What is kept of an entry: enough to draw the tree, without messages and images.
function brief(entry) {
  const { id, parentId = null, type, message } = entry, kept = { id, parent: parentId, type };
  if (type === 'message') {
    kept.role = message?.role;
    if (kept.role === 'user') Object.assign(kept, { text: textOf(message.content), at: Date.parse(entry.timestamp) || message.timestamp || 0 });
    if (kept.role === 'assistant' && Array.isArray(message.content)) {
      kept.edits = message.content.filter(b => b.type === 'toolCall' && ['edit', 'write'].includes(b.name) && typeof b.arguments?.path === 'string').map(b => ({ call: b.id, path: b.arguments.path }));
    }
    if (kept.role === 'toolResult' && message.isError) kept.failed = message.toolCallId;
  }
  if (type === 'branch_summary') Object.assign(kept, { text: String(entry.summary ?? ''), from: entry.fromId });
  if (type === 'label') Object.assign(kept, { target: entry.targetId, label: entry.label });
  return kept;
}

// nodes: your messages, oldest first. parent: the message of yours before it; after: the entry it follows, the same for
// every version of a message; tip: where to go on after its reply; files: what Pi changed in answer to it.
// here: the last message of yours where Pi is.
function outline(entries, leaf, cwd) {
  const nodes = new Map(), at = new Map(), failed = new Set(entries.map(e => e.failed).filter(Boolean)), labels = new Map();
  const start = { node: null, after: null, summary: null };
  for (const e of entries) {
    const up = at.get(e.parent) ?? start;
    if (e.role === 'user') {
      nodes.set(e.id, { id: e.id, parent: up.node, after: up.after, text: e.text.slice(0, 400), at: e.at, tip: e.id, files: [], summary: up.summary });
      at.set(e.id, { node: e.id, after: e.id, summary: null });
      continue;
    }
    const message = shown.has(e.role); // others, such as a new system prompt, can come between versions and what they follow
    at.set(e.id, { node: up.node, after: message ? e.id : up.after, summary: e.type === 'branch_summary' ? { text: e.text, from: e.from } : message ? null : up.summary });
    if (e.type === 'label') labels.set(e.target, e.label);
    const node = nodes.get(up.node);
    if (!node) continue;
    if (e.type !== 'label' && e.type !== 'custom_message') node.tip = e.id;
    for (const { call, path } of e.edits ?? []) {
      const file = isAbsolute(path) && !relative(cwd, path).startsWith('..') ? relative(cwd, path) : path.replace(/^\.\//, '');
      if (!failed.has(call) && !node.files.includes(file)) node.files.push(file);
    }
  }
  for (const [target, label] of labels) {
    const node = label && nodes.get(at.get(target)?.node);
    if (node && (!node.label || target === node.id)) Object.assign(node, { label, named: target }); // named: the entry with the name
  }
  for (const node of nodes.values()) if (node.summary) node.summary = { text: node.summary.text, from: at.get(node.summary.from)?.node ?? null };
  const here = at.get(leaf)?.node ?? null;
  if (here && !labels.has(leaf)) { const last = entries.find(e => e.id === leaf); if (last.type !== 'label' && last.type !== 'custom_message') nodes.get(here).tip = leaf; }
  return { nodes: [...nodes.values()], here };
}
// Your messages from the start of the chat to one of them.
function pathTo({ nodes }, id) {
  const byId = new Map(nodes.map(n => [n.id, n])), path = [];
  for (let node = byId.get(id); node; node = byId.get(node.parent)) path.unshift(node.id);
  return path;
}

// ask(entry, record): sends to a chat's Pi and resolves to its answer's data.
function createBranches({ ask, broadcast }) {
  async function read(entry) {
    let { tree } = entry;
    const since = tree?.entries.at(-1)?.id;
    let data = since && await ask(entry, { type: 'get_entries', since }).catch(() => null);
    if (!data || entry.tree !== tree) { data = await ask(entry, { type: 'get_entries' }); tree = null; }
    // Asked twice at once: each answer adds only what isn't there yet.
    const known = new Set(tree?.entries.map(e => e.id)), entries = [...tree?.entries ?? [], ...data.entries.filter(e => !known.has(e.id)).map(brief)];
    entry.tree = { entries, leaf: data.leafId };
    return outline(entries, data.leafId, entry.cwd);
  }
  // Older versions of Pi, or one whose extension didn't load, can show branches but not move.
  const can = async entry => entry.canBranch ??= !!(await ask(entry, { type: 'get_commands' })).commands?.some(c => c.name === 'texture-branch');
  async function run(entry, request) {
    if (!await can(entry)) throw Error('This version of Pi can’t change branches.');
    const id = randomUUID();
    const answer = new Promise((resolve, reject) => { (entry.branching ??= new Map()).set(id, { resolve, reject }); });
    try {
      const [result] = await Promise.all([answer, ask(entry, { type: 'prompt', message: '/texture-branch ' + JSON.stringify({ ...request, ask: id }) })]);
      if (result.error) throw Error(result.error);
      return result;
    } finally { entry.branching.delete(id); }
  }
  return {
    outline: async entry => ({ ...await read(entry), moves: await can(entry) }),
    // The messages from one of yours (from; null: the first) to the end of a branch (tip).
    async messages(entry, tip, from) {
      const { entries } = await ask(entry, { type: 'get_entries' }), byId = new Map(entries.map(e => [e.id, e])), messages = [];
      for (let e = byId.get(tip); e; e = byId.get(e.parentId)) {
        if (e.type === 'message' && shown.has(e.message?.role)) messages.unshift(e.message);
        // What a monitor printed, which the chat shows too.
        if (e.type === 'custom_message' && e.customType === 'texture-monitor') messages.unshift({ role: 'custom', customType: e.customType, content: e.content, details: e.details, display: e.display, timestamp: Date.parse(e.timestamp) || 0 });
        if (e.id === from) break;
      }
      return messages;
    },
    // Moves Pi: before one of your messages, or to the end of a branch. Clients then show where it is.
    async move(entry, { id, summarize }) {
      const was = await read(entry);
      const { cancelled } = await run(entry, { id, summarize });
      if (cancelled) throw Error('An extension cancelled the change of branch.');
      const now = await read(entry);
      broadcast({ type: 'texture_branch', chatId: entry.chatId, was: pathTo(was, was.here), path: pathTo(now, now.here), tip: now.nodes.find(n => n.id === now.here)?.tip ?? null });
    },
    async name(entry, id, name) {
      await run(entry, { id, name });
      broadcast({ type: 'texture_branches', chatId: entry.chatId });
    },
    // Pi's answers to the command; true when this record was one, which clients don't see.
    took(entry, record) {
      if (record.type !== 'extension_ui_request' || record.method !== 'setStatus' || record.statusKey !== 'texture-branch') return false;
      try { const answer = JSON.parse(record.statusText); entry.branching?.get(answer.ask)?.resolve(answer); } catch {}
      return true;
    },
    ended(entry) { for (const { reject } of entry.branching?.values() ?? []) reject(Error('Pi is not connected')); },
  };
}
module.exports = { createBranches };
