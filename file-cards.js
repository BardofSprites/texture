// Files Pi makes: a compact card under its answer for each document, spreadsheet, PDF, image or web page it created or
// changed, which opens into a preview (documents in a sandboxed page, file-view.js; images in the image viewer). Links to
// such files in a reply open the same card. files.cjs reads the files, on this device or the one the chat runs on.
const fileKinds = {
  word: 'docx docm dotx doc odt rtf epub pages', sheet: 'xlsx xlsm xls ods csv tsv numbers', slides: 'pptx ppt odp', pdf: 'pdf',
  web: 'html htm', image: 'png jpg jpeg gif webp svg bmp avif', media: 'mp4 webm mov mp3 wav m4a ogg',
};
const fileLook = Object.fromEntries(Object.entries(fileKinds).flatMap(([look, list]) => list.split(' ').map(ext => [ext, look])));
const filePage = '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>';
const svgIcon = inner => '<svg viewBox="0 0 24 24" aria-hidden="true">' + inner + '</svg>';
const fileIcons = {
  word: svgIcon(filePage + '<path d="M8 12h8"/><path d="M8 16h5"/>'),
  sheet: svgIcon('<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/><path d="M9 3v18"/>'),
  slides: svgIcon('<path d="M2 3h20"/><path d="M21 3v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3"/><path d="m7 21 5-5 5 5"/>'),
  pdf: svgIcon(filePage + '<path d="M9 18v-6h2a1.8 1.8 0 0 1 0 3.6H9"/>'),
  web: svgIcon('<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>'),
  image: svgIcon('<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>'),
  media: svgIcon('<circle cx="12" cy="12" r="10"/><path d="m10 8 6 4-6 4Z"/>'),
  open: widgetIcons.open,
  folder: stepIcons.list,
  save: svgIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>'),
};
const showableExt = '(?:' + Object.keys(fileLook).join('|') + ')';
// Whether a link's target is a file with a card (a web address isn't).
const isShowable = target => new RegExp('\\.' + showableExt + '$', 'i').test(target) && !/^(?!file:)[a-z][a-z0-9+.-]+:/i.test(target);
const fileSize = n => n < 1024 ? n + ' B' : n < 1024 * 1024 ? Math.round(n / 1024) + ' KB' : (n / 1024 / 1024).toFixed(1) + ' MB';

// The calls for the device a file is on ('local': this one; for the web and phone, the server).
const elsewhere = device => !!device && device !== 'local';
const fileCall = (device, method, ...args) => elsewhere(device) ? pi.deviceCall(device, method, args) : pi[method](...args);
// { target: what fileInfo knows of it }, with mtime in this device's time. None when the device can't say.
async function askFiles(device, targets) {
  if (!targets.length) return { files: {}, ahead: 0 };
  const { now, files } = await fileCall(device, 'fileInfo', targets).catch(() => ({ now: Date.now(), files: {} }));
  return { files, ahead: now - Date.now() };
}
const chatWith = node => [...chats.values()].find(chat => chat.el.contains(node)) ?? active;

// Files named in a step: what Pi wrote or edited, and anything a command or another tool mentions. Which of those were
// really made is told by when they changed (showFileCards).
const quotedFile = new RegExp('(["\'`])([^"\'`\\n]{1,300}?\\.' + showableExt + ')\\1', 'gi');
const plainFile = new RegExp('[^\\s"\'`<>|;(),=\\[\\]{}*?]{1,300}?\\.' + showableExt + '(?![\\w.-]*\\w)', 'gi');
function noteFiles(work, name, args, output) {
  if (['read', 'grep', 'find', 'ls', 'show_widget', 'visualize_read_me'].includes(name)) return;
  const found = work.files ??= new Map(); // target -> whether Pi's own write or edit made it
  // Names in a command and its output may be from a folder it went to.
  const into = name === 'bash' ? [...String(args?.command ?? '').matchAll(/\bcd\s+["']?([^\s"';&|]+)/g)].slice(0, 5).map(m => m[1].replace(/\/$/, '')) : [];
  const mention = text => {
    text = String(text).slice(0, 200_000);
    for (const target of [...[...text.matchAll(quotedFile)].map(m => m[2]), ...[...text.matchAll(plainFile)].map(m => m[0])]) {
      if (!isShowable(target)) continue;
      for (const path of [target, ...(/^[/~]/.test(target) ? [] : into.map(folder => folder + '/' + target))]) if (found.size < 200 && !found.has(path)) found.set(path, false);
    }
  };
  const written = (name === 'write' || name === 'edit') && typeof args?.path === 'string';
  if (written && isShowable(args.path)) return void found.set(args.path, true);
  for (const value of Object.values(args ?? {})) if (typeof value === 'string') mention(value); // a script it wrote may name what it makes
  if (!written) mention(output ?? '');
}
// The cards for a finished stretch of work, under the answer it led to. at: when it ended, for a chat being reopened.
async function showFileCards(chat, work, at) {
  if (!work.files?.size) return;
  const targets = [...work.files.keys()], since = work.started - 2000, until = at ? at + 5000 : Infinity;
  const { files, ahead } = await askFiles(chat.device, targets);
  const made = new Map();
  for (const target of targets) {
    const file = files[target], changed = file && (at ? file.mtime : file.mtime - ahead);
    // Outside the project there is nothing to show; on this computer it can still be opened.
    if (!file || made.has(file.path) || (file.outside && (pi.remote || elsewhere(chat.device)))) continue;
    if (work.files.get(target) || (changed >= since && changed <= until)) made.set(file.path, file);
  }
  if (!made.size || !work.el.isConnected) return;
  const cards = [...made.values()].map(file => fileCard(file, chat.device));
  const next = work.el.nextElementSibling;
  const box = fileBox(next?.matches('.message.assistant') ? next : work.el);
  if (chat === active) follow();
  const extra = cards.splice(6);
  box.append(...cards);
  if (!extra.length) return;
  const more = Object.assign(document.createElement('button'), { type: 'button', className: 'file-more', textContent: extra.length + ' more' });
  more.onclick = () => more.replaceWith(...extra);
  box.append(more);
}
// The cards under a message, made when it has none yet.
function fileBox(message) {
  if (message.nextElementSibling?.matches('.file-cards')) return message.nextElementSibling;
  const box = Object.assign(document.createElement('div'), { className: 'file-cards' });
  message.after(box);
  return box;
}

function fileCard(file, device) {
  const ext = file.name.split('.').pop().toLowerCase(), look = fileLook[ext] ?? 'word';
  const card = document.createElement('section');
  card.className = 'artifact file-card';
  card.dataset.path = file.path;
  card.innerHTML = '<div class="artifact-bar"><button type="button" class="file-main"><span class="file-icon">' + fileIcons[look] + '</span><span class="file-name"></span><span class="file-meta"></span></button>' +
    '<button type="button" class="file-action file-window" title="Open in a window" aria-label="Open in a window" hidden>' + fileIcons.open + '</button>' +
    '<button type="button" class="file-action file-save"></button></div><p class="file-problem" role="status" hidden></p>';
  const main = card.querySelector('.file-main'), save = card.querySelector('.file-save'), wide = card.querySelector('.file-window'), problem = card.querySelector('.file-problem');
  card.querySelector('.file-name').textContent = main.title = file.name;
  card.querySelector('.file-meta').textContent = ext.toUpperCase() + ' · ' + fileSize(file.size);
  const say = text => { problem.textContent = text ?? ''; problem.hidden = !text; };
  const reveals = !pi.remote && !elsewhere(device); // the file is on this computer
  save.innerHTML = fileIcons[reveals ? 'folder' : 'save'];
  save.title = reveals ? 'Show in folder' : 'Download';
  save.setAttribute('aria-label', save.title);
  const keep = () => reveals ? pi.showFile(file.path) : pi.remote ? pi.downloadFile(device, file.path) : pi.saveDeviceFile(device, file.path);
  save.onclick = () => { say(); keep().catch(err => say(fileError(err))); };

  const shows = file.kind && !file.outside;
  let frame = null, loading = false;
  const close = () => { frame?.remove(); frame = null; wide.hidden = true; main.setAttribute('aria-expanded', 'false'); };
  card.open = async () => {
    if (frame || loading) return;
    say();
    if (!shows) return (reveals ? pi.openPath(file.path) : keep()).catch(err => say(fileError(err)));
    loading = true;
    card.classList.add('loading');
    try {
      if (file.kind === 'image') { const { mime, data } = await fileCall(device, 'fileData', file.path); showImage('data:' + mime + ';base64,' + data); return; }
      const page = crypto.randomUUID() + '.html';
      if (file.kind === 'html') {
        const source = new TextDecoder().decode(Uint8Array.from(atob((await fileCall(device, 'fileData', file.path)).data), c => c.charCodeAt(0)));
        if (source.length > 2_500_000) throw Error('This file is too large to show here (' + fileSize(file.size) + ').');
        await pi.artifact(sanitizePage(source), page);
      } else if (elsewhere(device)) await pi.deviceFilePreview(device, file.path, viewerPage(file.kind, file.name), page);
      else await pi.filePreview(file.path, viewerPage(file.kind, file.name), page);
      frame = document.createElement('div');
      frame.className = 'artifact-frame';
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.title = file.name;
      frame.append(iframe);
      card.append(frame);
      iframe.src = pageURL(page);
      wide.hidden = false;
      wide.onclick = () => pi.openArtifact(page, file.name.slice(0, 200)).catch(err => say(fileError(err)));
      main.setAttribute('aria-expanded', 'true');
    } catch (err) { say(fileError(err)); }
    finally { loading = false; card.classList.remove('loading'); }
  };
  if (shows && file.kind !== 'image') main.setAttribute('aria-expanded', 'false');
  main.onclick = () => frame ? close() : card.open();
  return card;
}
const fileError = err => { const text = cleanError(err); return /^Unknown request/.test(text) ? 'That device runs an older Texture server: update it to see its files here.' : text; };

// The page a document is shown in: files.cjs puts the viewer and the file where the markers are, and sanitizePage adds
// the policy that keeps it offline.
function viewerPage(kind, name) {
  const page = new DOMParser().parseFromString('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title></title><style></style></head><body><main id="view"></main></body></html>', 'text/html');
  page.title = name;
  page.querySelector('style').textContent = viewerStyle;
  page.body.dataset.kind = kind;
  for (const lib of [...(kind === 'pdf' ? ['pdfjs'] : []), 'file-view']) { const script = page.createElement('script'); script.dataset.textureLib = lib; page.head.append(script); }
  const file = page.createElement('script'); file.dataset.textureFile = ''; page.body.append(file);
  return sanitizePage('<!doctype html>' + page.documentElement.outerHTML);
}
const viewerStyle = `:root{color-scheme:light}*{box-sizing:border-box}body{margin:0;background:#fff;color:#1b1b1a;font:14px/1.5 system-ui,sans-serif}
.say,.note{margin:0;padding:22px 16px;text-align:center;color:#6b6a66}.note{padding:12px 16px;font-size:12px}
.word{max-width:800px;margin:0 auto;padding:28px clamp(16px,6vw,56px);font:11pt/1.5 Calibri,Carlito,'Segoe UI',system-ui,sans-serif;overflow-wrap:break-word}
.word p{margin:0 0 .6em;min-height:1em}.word :is(h1,h2,h3,h4,h5,h6){margin:1em 0 .4em;line-height:1.25}.word h1{font-size:20pt}.word h2{font-size:16pt}.word h3{font-size:13pt}.word :is(h4,h5,h6){font-size:11pt}
.word>:first-child{margin-top:0}.word .item{margin-bottom:.25em}.word .label{display:inline-block;min-width:1.6em;margin-left:-1.6em}
.word img{max-width:100%;height:auto;vertical-align:middle}.word .link{color:#0b57d0;text-decoration:underline}.word .box{display:block;margin:.5em 0;padding:8px 10px;border:1px solid #d8d7d2}
.word .page-break{display:block;margin:1.4em 0;border-top:1px dashed #d8d7d2}.word .missing{display:inline-block;padding:4px 10px;border:1px dashed #c4c3bd;border-radius:6px;color:#6b6a66;font-size:12px}
.word .wide{overflow-x:auto;margin:.6em 0}.word table{border-collapse:collapse}.word td{padding:4px 8px;border:1px solid #c4c3bd;vertical-align:top}.word td>p:last-child{margin-bottom:0}
.word .footnotes{margin-top:2em;padding:.8em 0 0 1.6em;border-top:1px solid #d8d7d2;font-size:9pt}
.tabs{position:sticky;top:0;z-index:3;display:flex;gap:2px;overflow-x:auto;padding:6px 8px 0;background:#f3f2ee;border-bottom:1px solid #d8d7d2}
.tabs button{flex:none;padding:6px 12px;border:1px solid transparent;border-bottom:0;border-radius:7px 7px 0 0;background:none;color:#6b6a66;font:13px system-ui,sans-serif;cursor:pointer}
.tabs button[aria-selected=true]{background:#fff;border-color:#d8d7d2;color:#1b1b1a}
.sheet{overflow-x:auto}.grid{border-collapse:separate;border-spacing:0;font-size:13px;font-variant-numeric:tabular-nums}
.grid :is(td,th){max-width:320px;padding:3px 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border:solid #e4e3de;border-width:0 1px 1px 0;text-align:start}
.grid th{background:#f7f6f3;color:#85837b;font-weight:400;text-align:center}.grid tbody th{position:sticky;left:0}.grid .right{text-align:end}.grid .bold{font-weight:600}.grid .formula{color:#85837b;font-family:ui-monospace,monospace;font-size:12px}
.pdf{padding:10px;background:#e9e8e4}.pdf .page{max-width:1000px;margin:0 auto 10px;background:#fff;box-shadow:0 1px 4px rgb(0 0 0/18%)}.pdf canvas{display:block;width:100%;height:100%}`;

// Links in the chat. In a chat on a server, its files are looked for there first, then the copy of the folder here.
async function resolveLinks(root, tokens) {
  const { device } = chatWith(root) ?? {};
  const [found, there] = await Promise.all([pi.resolvePaths(tokens).catch(() => ({})), elsewhere(device) ? askFiles(device, tokens.filter(isShowable)) : { files: {} }]);
  for (const [token, file] of Object.entries(there.files)) found[token] = file.path;
  return found;
}
// A link to such a file: opens its card under the message the link is in (one that is there already, if so). What can't
// be shown (outside the project, say) opens as other links do.
async function openFileLink(link, target) {
  const { device } = chatWith(link), message = link.closest('.message');
  const file = (await askFiles(device, [target])).files[target];
  if (!file || !message || (file.outside && !elsewhere(device))) return pi.openPath(target);
  const box = message.nextElementSibling?.matches('.file-cards') ? message.nextElementSibling : null;
  let card = [...box?.querySelectorAll('.file-card') ?? []].find(c => c.dataset.path === file.path);
  if (!card) { card = fileCard(file, device); fileBox(message).prepend(card); }
  await card.open();
  card.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
