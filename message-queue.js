// Queued messages: what you send while Pi works waits above the message box and goes out in order as Pi finishes.
// The backend holds the queue (queue.cjs) and tells every client about it (texture_queue); this shows it.
// chat.queue: { held, items: [{ id, text, images, going, branch }], summing }. held: it waits for you, after Stop or a failed reply.
const queueIcons = {
  branch: '<path d="M21 12h-8"/><path d="M21 6H8"/><path d="M21 18h-8"/><path d="M3 6v4c0 1.1.9 2 2 2h3"/><path d="M3 10v6c0 1.1.9 2 2 2h3"/>',
  waiting: '<path d="M12 6v6l4 2"/><circle cx="12" cy="12" r="10"/>',
  held: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
  image: '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
  steer: '<path d="m15 10 5 5-5 5"/><path d="M4 4v7a4 4 0 0 0 4 4h12"/>',
  send: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
  edit: '<path d="M21.2 6.8a2.8 2.8 0 0 0-4-4L3.8 16.2 2 22l5.8-1.8z"/>',
  remove: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
};
const queueIcon = name => '<svg viewBox="0 0 24 24" aria-hidden="true">' + queueIcons[name] + '</svg>';
// Commands that change the session Pi is working in.
const notWhileWorking = new Set(['compact', 'clone']);

// A server with an older Texture can't queue: it says so here, before anything is sent, so your text stays.
async function canQueue(chat) {
  const here = chat.device === 'local';
  if (here && !pi.remote) return; // the desktop app itself; the Android app can be newer than the server it is on
  try { await api(chat.device).queue(chat.id, 'take', ''); } catch (err) {
    throw /Unknown request/.test(err.message) ? Error('Update Texture on ' + (here ? 'your server' : deviceOf(chat.device).name) + ' to queue messages while Pi works.') : err;
  }
}

let queueShown = '';
// Called with every change of the chat in front (see controls). readOnly: another device has the project.
function renderQueue(readOnly) {
  const list = document.getElementById('queue'), chat = active;
  const { items = [], held = false } = (!chat?.opening && chat?.queue) || {};
  const shown = JSON.stringify([chat?.id, held, !!chat?.busy, !!readOnly, items]);
  if (shown === queueShown) return;
  queueShown = shown;
  list.hidden = !items.length;
  list.replaceChildren(...items.map(item => {
    const row = document.createElement('li');
    row.innerHTML = queueIcon(item.branch ? 'branch' : held && !item.going ? 'held' : 'waiting');
    row.firstChild.setAttribute('class', 'queue-mark');
    const text = document.createElement('span');
    text.className = 'queue-text';
    text.textContent = item.text.replace(/^(?:>.*\n+)+(?=\S)/, '').replace(/\s+/g, ' ').trim(); // without the reply it quotes
    text.title = (item.branch ? 'Goes to another branch\n\n' : '') + item.text;
    row.append(text);
    if (item.images) {
      const images = document.createElement('span');
      images.className = 'queue-images';
      images.innerHTML = queueIcon('image');
      images.append(item.images);
      images.title = item.images === 1 ? '1 image' : item.images + ' images';
      row.append(images);
    }
    if (item.going) {
      row.className = 'going';
      const state = document.createElement('span');
      state.className = 'queue-state';
      state.textContent = 'Sending…';
      state.title = item.branch ? '' : 'Pi reads it after its current step';
      row.append(state);
      return row;
    }
    const buttons = document.createElement('span');
    buttons.className = 'queue-buttons';
    const button = (name, label, title, run, words = '') => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'queue-' + name; b.title = title; b.disabled = !!readOnly;
      b.setAttribute('aria-label', label);
      b.innerHTML = queueIcon(name === 'send' && steering ? 'steer' : name);
      b.append(words);
      b.onclick = async () => {
        for (const other of buttons.children) other.disabled = true;
        try { await run(); } catch (err) { error(cleanError(err), chat); }
        queueShown = ''; // drawn again, whatever came of it
        controls();
      };
      buttons.append(b);
    };
    const steering = chat.busy && !item.branch; // a message for another branch can't join the work
    button('send', steering ? 'Steer' : 'Send', steering ? 'Send into the current work now' : chat.busy ? 'Stop Pi and send now' : 'Send now; the rest follow', () => api(chat.device).queue(chat.id, 'steer', item.id), steering ? 'Steer' : 'Send');
    button('edit', 'Edit', 'Edit', () => editQueued(chat, item.id));
    button('remove', 'Remove', 'Remove', () => api(chat.device).queue(chat.id, 'take', item.id));
    row.append(buttons);
    return row;
  }));
}

// Puts a queued message back in the message box, before anything already typed there.
async function editQueued(chat, id) {
  const item = await api(chat.device).queue(chat.id, 'take', id);
  if (!item) return; // it went out meanwhile
  const images = item.images.map(image => ({ kind: 'image', name: image.name ?? 'Image', mimeType: image.mimeType, data: image.data }));
  if (item.branch && chat === active && chat.tree) {
    const { id, node, summarize } = item.branch;
    if (id === node && await startEdit(chat, node, { text: item.message, attachments: images, summarize })) return;
    if (id !== node) { await viewBranch(chat, node); chat.sum = summarize; }
  }
  const joined = typed => item.message + (typed.trim() ? '\n\n' + typed : '');
  if (chat !== active) { // you moved to another chat in the meantime: it waits there
    chat.draft = joined(chat.draft);
    chat.attachments = [...images, ...chat.attachments];
    return;
  }
  prompt.value = joined(prompt.value);
  attachments = [...images, ...attachments];
  renderAttachments();
  saveDraftNow();
  prompt.focus();
  prompt.setSelectionRange(item.message.length, item.message.length);
}
