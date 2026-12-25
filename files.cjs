// Files Pi makes: what the file cards in the chat (file-cards.js) show, preview and download. Used by backend.cjs, by
// main.cjs and server.cjs for their own ways to save a file, and by hub.cjs for files on another device.
//
// These files can come from anywhere, so: only known types are read, only inside the open folder (or among the files
// you uploaded) once links are resolved, and only up to a size. Documents are never opened here: their bytes go into a
// preview page (an artifact, sandboxed and offline), where file-view.js reads them.
const { constants, existsSync } = require('node:fs');
const { mkdir, open, readFile, realpath, rm, stat, writeFile } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { homedir } = require('node:os');
const { basename, extname, join, resolve, sep } = require('node:path');

const previewLimit = 25 * 1024 * 1024;
// How each type is previewed. The ones with '' have a card, but no preview.
const kinds = {
  '.docx': 'word', '.docm': 'word', '.dotx': 'word', '.pptx': 'slides', '.pptm': 'slides', '.ppsx': 'slides', '.potx': 'slides', '.xlsx': 'sheet', '.xlsm': 'sheet', '.csv': 'csv', '.tsv': 'csv', '.pdf': 'pdf',
  '.html': 'html', '.htm': 'html',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.webp': 'image', '.svg': 'image', '.bmp': 'image', '.avif': 'image',
  ...Object.fromEntries('doc xls ppt odt ods odp rtf epub pages numbers mp4 webm mov mp3 wav m4a ogg'.split(' ').map(ext => ['.' + ext, ''])),
};
const mimes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.avif': 'image/avif' };
const extOf = path => extname(path).toLowerCase();
const known = path => Object.hasOwn(kinds, extOf(path));
const megabytes = size => (size / 1024 / 1024).toFixed(size < 100 * 1024 * 1024 ? 1 : 0) + ' MB';

// The scripts a preview page may ask for with <script data-texture-lib="…"> (see viewerPage in file-cards.js).
// The .wasm ones are PDF.js's decoders for the image formats scanned PDFs use, and the .pfb ones its fonts for symbols; they go in as text.
const libraries = {
  'file-view': ['file-view.js'],
  pdfjs: ['legacy/build/pdf.worker.min.mjs', 'legacy/build/pdf.min.mjs', 'wasm/jbig2.wasm', 'wasm/openjpeg.wasm', 'standard_fonts/FoxitSymbol.pfb', 'standard_fonts/FoxitDingbats.pfb'].map(path => 'node_modules/pdfjs-dist/' + path),
};
// Without PDF.js, a PDF has a card but no preview.
if (!libraries.pdfjs.every(path => existsSync(join(__dirname, path)))) kinds['.pdf'] = '';
const libraryCache = new Map();
async function library(path) {
  const binary = /\.(wasm|pfb)$/.test(path);
  if (!libraryCache.has(path)) libraryCache.set(path, await readFile(join(__dirname, path), binary ? 'base64' : 'utf8'));
  if (binary) return '<script type="text/plain" id="' + basename(path) + '">' + libraryCache.get(path) + '</script>';
  return '<script' + (path.endsWith('.mjs') ? ' type="module"' : '') + '>' + libraryCache.get(path).replace(/<(\/script|!--)/gi, '\\x3c$1') + '</script>';
}

// What can be told from the first bytes, so the card can say it plainly. null: go ahead.
function problemWith(kind, data) {
  if (!data.length) return 'This file is empty.';
  if (kind === 'word' || kind === 'slides' || kind === 'sheet') {
    if (data.subarray(0, 2).toString('latin1') === 'PK') return null;
    // An Office file with a password is an older kind of container, with the encrypted document inside.
    if (data.subarray(0, 4).toString('hex') === 'd0cf11e0' && data.includes(Buffer.from('EncryptedPackage', 'utf16le'))) return 'This file is password-protected.';
    return 'This file is damaged, or not what its name says.';
  }
  if (kind === 'pdf' && !data.subarray(0, 1024).includes('%PDF-')) return 'This file is damaged, or not what its name says.';
  return null;
}

// artifactPath(name): where a preview page is kept (backend.cjs). dataDir: uploads are in its uploads folder.
function createFiles({ dataDir, artifactPath }) {
  // Where a target (a path from the chat) really is: { path, real, info, outside }, or null when there is no such file.
  async function locate(client, target) {
    if (typeof target !== 'string' || !target || target.length > 4096 || target.includes('\0') || !client.workspace) return null;
    const exact = target.startsWith('~/') ? join(homedir(), target.slice(2)) : resolve(client.workspace, target);
    for (const path of new Set([exact, client.resolveLink(target)])) {
      if (!path) continue;
      const real = await realpath(path).catch(() => null);
      const info = real && await stat(real).catch(() => null);
      if (!info?.isFile()) continue;
      const roots = await Promise.all([client.workspace, join(dataDir, 'uploads')].map(root => realpath(root).catch(() => null)));
      return { path, real, info, outside: !roots.some(root => root && real.startsWith(root.endsWith(sep) ? root : root + sep)) };
    }
    return null;
  }
  // Opens a file that locate found. It must still be the same file, not a link put there since.
  async function openFile({ real, info }) {
    const handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const now = await handle.stat();
      if (!now.isFile() || now.ino !== info.ino || now.dev !== info.dev || await realpath(real) !== real) throw Error('This file changed. Try again.');
      return { handle, size: now.size };
    } catch (error) { await handle.close(); throw error; }
  }
  async function allowed(client, target) {
    const file = await locate(client, target);
    if (!file) throw Error('This file no longer exists.');
    if (!known(file.path) || !known(file.real)) throw Error('Texture doesn’t show this type of file.');
    if (file.outside) throw Error('This file is outside the project’s folder, so it isn’t shown here.');
    return file;
  }
  async function read(client, target, limit = previewLimit) {
    const file = await allowed(client, target);
    const { handle, size } = await openFile(file);
    try {
      if (size > limit) throw Error('This file is too large to show here (' + megabytes(size) + ').');
      const data = Buffer.alloc(size);
      let at = 0;
      while (at < size) { const { bytesRead } = await handle.read(data, at, size - at, at); if (!bytesRead) break; at += bytesRead; }
      return { name: basename(file.path), data: data.subarray(0, at) };
    } finally { await handle.close(); }
  }

  // The page file-cards.js made, with the viewer's scripts and the file put in. Only the latest ones are kept.
  const pages = [];
  async function writePreview({ name, data }, source, page) {
    if (typeof source !== 'string' || source.length > 200_000) throw Error('Invalid preview');
    const path = artifactPath(page);
    if (data.length > previewLimit) throw Error('This file is too large to show here (' + megabytes(data.length) + ').');
    const problem = problemWith(kinds[extOf(name)], data);
    if (problem) throw Error(problem);
    const parts = source.split(/(<script data-texture-(?:lib="[\w-]+"|file(?:="")?)><\/script>)/);
    for (const [i, part] of parts.entries()) {
      if (i % 2 === 0) continue;
      const lib = /lib="([\w-]+)"/.exec(part)?.[1];
      if (!lib) parts[i] = '<script type="text/plain" id="texture-file">' + data.toString('base64') + '</script>';
      else parts[i] = Object.hasOwn(libraries, lib) ? (await Promise.all(libraries[lib].map(library))).join('') : '';
    }
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
    await writeFile(path, parts.join(''), { mode: 0o600 });
    pages.push(path);
    while (pages.length > 20) await rm(pages.shift(), { force: true });
    return page;
  }

  // Downloads in a browser: a random address that works for five minutes (server.cjs serves it).
  const tickets = new Map();
  function ticket(entry) {
    const now = Date.now();
    for (const [id, t] of tickets) if (t.until < now) tickets.delete(id);
    if (tickets.size >= 20) tickets.delete(tickets.keys().next().value);
    const id = randomUUID();
    tickets.set(id, { ...entry, until: now + 5 * 60_000 });
    return id;
  }
  // { name, size, stream() } or { name, size, data }; null when the address is unknown or too old.
  async function download(id) {
    const entry = tickets.get(id);
    if (!entry || entry.until < Date.now()) return null;
    if (entry.data) return { name: entry.name, size: entry.data.length, data: entry.data };
    const { handle, size } = await openFile(entry.file);
    return { name: entry.name, size, stream: () => handle.createReadStream({ start: 0, end: Math.max(0, size - 1) }), close: () => handle.close() };
  }

  return {
    locate, read, writePreview, ticket, download,
    handlersFor: client => ({
      // What is known about files the chat names, by the name it used. now: this device's clock, to compare mtime with.
      fileInfo: async targets => {
        if (!Array.isArray(targets)) throw Error('Invalid files');
        const files = {};
        await Promise.all(targets.slice(0, 400).map(async target => {
          const file = await locate(client, target);
          if (!file || !known(file.path) || !known(file.real)) return;
          files[target] = { path: file.path, name: basename(file.path), size: file.info.size, mtime: file.info.mtimeMs, kind: kinds[extOf(file.path)], outside: file.outside };
        }));
        return { now: Date.now(), files };
      },
      fileData: async target => {
        const { name, data } = await read(client, target);
        return { name, mime: mimes[extOf(name)] ?? 'application/octet-stream', data: data.toString('base64') };
      },
      filePreview: async (target, source, page) => writePreview(await read(client, target), source, page),
      fileTicket: async target => { const file = await allowed(client, target); return ticket({ name: basename(file.path), file }); },
    }),
  };
}
// A file another device sent (its fileData), checked before it is used here.
function received(file) {
  if (typeof file?.name !== 'string' || typeof file.data !== 'string' || file.data.length > previewLimit * 4 / 3 + 4) throw Error('Invalid file');
  return { name: basename(file.name), data: Buffer.from(file.data, 'base64') };
}

module.exports = { createFiles, received, libraries, previewLimit };
