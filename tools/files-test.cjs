// Tests file cards and previews: files.cjs on its own, then the web client in a (hidden) browser window, on a server with
// throwaway folders, at desktop and phone widths. Run with: npm run test:files. Needs pi on PATH; sends no prompts.
// TEXTURE_SHOTS=<folder> keeps screenshots.
const { app, BrowserWindow } = require('electron');
const { spawn } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { randomUUID } = require('node:crypto');
const { createFiles } = require('../files.cjs');

const root = mkdtempSync(join(tmpdir(), 'texture-files-test-')), projects = join(root, 'projects'), folder = join(projects, 'app'), outside = join(root, 'elsewhere');
for (const path of [folder, outside, join(root, 'made')]) mkdirSync(path, { recursive: true });
require('./file-fixtures.cjs')(folder, outside);
app.setPath('userData', join(root, 'electron'));
app.on('window-all-closed', () => {});
const check = (ok, what, found) => { if (!ok) throw Error('FAILED: ' + what + (found === undefined ? '' : '\n  got: ' + JSON.stringify(found)?.slice(0, 1500))); console.log('ok  ' + what + (process.env.TIMES ? '  ' + Math.round(performance.now()) : '')); };
const refused = async (promise, words) => { try { await promise; return false; } catch (error) { return words.test(error.message); } };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(ask, what, ms = 8000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { last = await ask(); if (last) return last; await wait(50); }
  throw Error('FAILED: ' + what);
}
// A call into a page that gives up rather than hang.
const within = (promise, what, ms = 8000) => Promise.race([promise, wait(ms).then(() => { throw Error('FAILED: no answer in ' + ms / 1000 + ' s: ' + what.slice(0, 200)); })]);
const hasPdf = existsSync(join(__dirname, '..', 'node_modules/pdfjs-dist/legacy/build/pdf.min.mjs'));

async function backendTest() {
  const files = createFiles({ dataDir: root, artifactPath: name => join(root, 'made', name) });
  const client = { workspace: folder, resolveLink: target => resolve(folder, target) }, calls = files.handlersFor(client);
  const { files: found } = await calls.fileInfo(['Quarterly report.docx', 'notes.txt', 'missing.docx', 'link.docx', 'linked/private.docx', '../../elsewhere/private.docx', 'slides.pptx', 'old.ppt']);
  check(found['Quarterly report.docx']?.kind === 'word' && !found['Quarterly report.docx'].outside && found['slides.pptx'].kind === 'slides' && found['old.ppt'].kind === '' && !found['notes.txt'] && !found['missing.docx'], 'fileInfo knows the files worth a card', found);
  for (const target of ['link.docx', 'linked/private.docx', '../../elsewhere/private.docx', join(outside, 'private.docx')]) {
    check(await refused(calls.fileData(target), /outside/) && await refused(calls.fileTicket(target), /outside/), 'refuses ' + target.replace(root, ''));
  }
  check(await refused(calls.fileData('notes.txt'), /type/) && await refused(calls.fileData('/etc/passwd'), /type/), 'refuses other types');
  check(await refused(calls.fileData('huge.csv'), /too large/), 'refuses a file over the limit');
  const id = await calls.fileTicket('data.csv');
  const got = await files.download(id);
  await got.close();
  check(got.name === 'data.csv' && await files.download(randomUUID()) === null, 'downloads need their ticket');
}

async function main() {
  await backendTest();
  const port = 20000 + Math.floor(Math.random() * 20000), key = randomUUID() + randomUUID(), base = 'http://127.0.0.1:' + port;
  const server = spawn(process.execPath, [join(__dirname, '..', 'server.cjs')], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PORT: String(port), TEXTURE_HOST: '127.0.0.1', TEXTURE_ACCESS_KEY: key, TEXTURE_DATA: join(root, 'data'), TEXTURE_PROJECTS: projects,
      PI_CODING_AGENT_DIR: join(root, 'agent'), TEXTURE_SMOKE: '1' }, stdio: ['ignore', 'ignore', 'inherit'],
  });
  try {
    await until(async () => (await fetch(base + '/health').catch(() => null))?.ok, 'server did not start');
    const win = new BrowserWindow({ width: 1080, height: 800, show: false, webPreferences: { sandbox: true, contextIsolation: true, offscreen: true, backgroundThrottling: false } });
    const contents = win.webContents, requests = [];
    contents.session.webRequest.onBeforeRequest((details, go) => { if (!details.url.startsWith(base) && !details.url.startsWith(base.replace('http', 'ws')) && !/^(?:data|blob|devtools):/.test(details.url)) requests.push(details.url); go({}); });
    const run = code => within(contents.executeJavaScript('(async () => { ' + code + ' })()', true), code);
    await win.loadURL(base + '/#key=' + key);
    await until(() => run('return typeof active === "object" && !!active?.ready'), 'the chat did not open', 20_000);
    await run('window.hostile = 0; addEventListener("message", e => { if (e.data === "hostile") hostile++; }); await pi.setFolder?.()').catch(() => {});
    await run(`const s = await pi.fileInfo(['app/data.csv']); if (!s.files['app/data.csv']) throw Error('folder')`);
    check(await run(`return (await Promise.all(['../x.html', 'x.html', crypto.randomUUID() + '.js'].map(page => pi.filePreview('app/data.csv', '<p>', page).then(() => 'written', e => e.message)))).every(m => m === 'Invalid artifact')`), 'preview pages only go where previews are kept');
    // What Pi would report: a script that makes files, one it writes, and an answer.
    const names = ['Quarterly report.docx', 'hostile.docx', 'bomb.docx', 'entities.docx', 'damaged.docx', 'locked.docx', 'budget.xlsx', 'data.csv', 'long.csv', 'paper.pdf', 'locked.pdf', 'scan.pdf', 'page.html', 'pixel.png', 'slides.pptx', 'empty.pptx', 'old.ppt', 'huge.csv', 'link.docx'];
    const now = new Date(); for (const name of names.slice(0, -1)) require('node:fs').utimesSync(join(folder, name), now, now);
    require('node:fs').utimesSync(join(folder, 'long.csv'), new Date(0), new Date(0)); // an old one, only mentioned
    const say = `const say = message => { onEvent({ type: 'message_start', message, chatId: active.id }); onEvent({ type: 'message_end', message, chatId: active.id }); };
      const step = (id, toolName, args, text) => { onEvent({ type: 'tool_execution_start', toolCallId: id, toolName, args, chatId: active.id }); onEvent({ type: 'tool_execution_end', toolCallId: id, result: { content: [{ type: 'text', text }] }, chatId: active.id }); };`;
    await run(say + `say({ role: 'user', content: 'Make the report' }); active.busy = true; onEvent({ type: 'agent_start', chatId: active.id });
      step('t1', 'bash', { command: 'cd app && python make.py' }, ${JSON.stringify('Saved: ' + names.map(n => '"' + n + '"').join(', ') + '\ntwo words.csv\nWrote: after a colon.csv\n')});
      step('t2', 'write', { path: 'app/renderer.js', content: 'x' }, 'ok');
      say({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done: see \`app/Quarterly report.docx\` and app/long.csv.' }] });
      onEvent({ type: 'agent_settled', chatId: active.id });`);
    const card = name => `[...document.querySelectorAll('.file-card')].find(c => c.dataset.path.endsWith(${JSON.stringify('/' + name)}))`;
    await until(() => run(`return !!${card('Quarterly report.docx')}`), 'no cards came up');
    const shown = await run(`document.querySelector('.file-more')?.click(); return [...document.querySelectorAll('.file-card .file-name')].map(n => n.textContent)`);
    check(names.filter(n => !['long.csv', 'link.docx'].includes(n)).every(n => shown.includes(n)), 'files a command made have cards', shown);
    check(['two words.csv', 'after a colon.csv'].every(n => shown.includes(n)), 'also with spaces in a name without quotes', shown);
    check(!shown.includes('long.csv') && !shown.includes('link.docx') && !shown.includes('renderer.js') && !shown.includes('notes.txt'), 'old files, links out of the project and source files have none', shown);
    check(await run(`return document.querySelector('.file-cards').previousElementSibling.matches('.message.assistant')`), 'the cards are under the answer');

    const frames = () => contents.mainFrame.framesInSubtree.filter(f => f.url.includes('/artifact/'));
    // Opens a card and gives what its page shows once it is done.
    async function preview(name) {
      const before = new Set(frames().map(f => f.url));
      await run(`await ${card(name)}.open(); ${card(name)}.scrollIntoView({ block: 'center' })`);
      const frame = await until(() => frames().find(f => !before.has(f.url)), name + ' has no preview');
      await until(() => within(frame.executeJavaScript('document.body?.dataset.done === "true"'), name, 2000).catch(() => false), name + ' did not finish');
      return { ask: code => within(frame.executeJavaScript(code), code), text: await within(frame.executeJavaScript('document.getElementById("view").innerText'), name) };
    }
    const problem = async name => { await run(`await ${card(name)}.open()`); return run(`return ${card(name)}.querySelector('.file-problem').textContent`); };
    const shot = async name => {
      if (!process.env.TEXTURE_SHOTS) return;
      mkdirSync(process.env.TEXTURE_SHOTS, { recursive: true });
      await wait(400);
      writeFileSync(join(process.env.TEXTURE_SHOTS, name + '.png'), (await within(contents.capturePage(), 'screenshot ' + name)).toPNG());
    };

    const word = await preview('Quarterly report.docx');
    check(/^Quarterly report/.test(word.text) && word.text.includes('Added text') && !word.text.includes('Removed text') && word.text.includes('Compared with last year.'), 'a DOCX shows its text and footnotes', word.text);
    check(await word.ask(`!!document.querySelector('h1') && [...document.querySelectorAll('.label')].map(l => l.textContent.trim()).join() === '1.,1a),2.' && document.querySelector('td[rowspan="2"]')?.innerText.trim() === 'North' && document.querySelector('img').naturalWidth === 1 && [...document.querySelectorAll('span')].some(s => s.textContent === 'up' && s.style.fontWeight === '700')`), 'with its headings, lists, tables, images and bold');
    check(await word.ask(`fetch('https://example.com').then(() => 'open', () => 'blocked')`) === 'blocked' && await word.ask(`(() => { try { return parent.document ? 'open' : ''; } catch { return 'blocked'; } })()`) === 'blocked' && await word.ask('location.origin === "null" || self.origin === "null"'), 'the preview has no network and can’t reach Texture');
    check(await word.ask(`(() => { const s = document.createElement('script'); s.textContent = 'window.ran = 1'; document.body.append(s); return window.ran === undefined; })()`), 'and runs no more scripts once the file is read');
    // The page has the app's colors, also after the theme changes; the file's own are adapted to a dark one.
    const paper = view => view.ask(`getComputedStyle(document.body).backgroundColor`), app = () => run(`return getComputedStyle(document.documentElement).backgroundColor`);
    const dark = await paper(word);
    check(dark === await app() && await word.ask(`document.documentElement.dataset.mode`) === 'dark', 'a DOCX has the theme’s colors', dark);
    const themes = await run(`return [activeTheme, THEMES.find(t => t.note === 'Light').id]`);
    await run(`applyTheme('${themes[1]}')`);
    await until(async () => await paper(word) !== dark && await paper(word) === await app(), 'an open DOCX did not follow the theme');
    await shot('word-light');
    await run(`applyTheme('${themes[0]}')`);
    await shot('word-desktop');

    const bad = await preview('hostile.docx');
    check(bad.text.includes('<script>parent.postMessage') && bad.text.includes('Still readable') && bad.text.includes('Linked image, not loaded'), 'a hostile DOCX is shown as plain text', bad.text);
    check(await bad.ask(`!document.querySelector('#view script, #view a, #view img, #view iframe, #view [onerror]') && !/url\\(/.test(document.getElementById('view').innerHTML.replace(/<span class="link"[^>]*>/g, ''))`), 'with no scripts, links, or images from outside it');
    check((await preview('bomb.docx')).text.includes('too large'), 'a DOCX that unpacks to too much stops');
    check((await preview('entities.docx')).text.includes('damaged'), 'a DOCX with XML entities is refused');
    check((await preview('damaged.docx')).text.includes('damaged'), 'a damaged DOCX says so');
    check(await problem('locked.docx') === 'This file is password-protected.', 'a DOCX with a password says so');
    check(/too large/.test(await problem('huge.csv')), 'a file over the limit says so');

    const sheet = await preview('budget.xlsx');
    check(['Item', 'Rent', '$1,234.50', '2025-01-01', '25%', '=SUM(B2:B3)', 'TRUE', '<img src=x onerror=alert(1)>'].every(t => sheet.text.includes(t)), 'an XLSX shows its values', sheet.text);
    check(await sheet.ask(`[...document.querySelectorAll('.tabs button')].map(b => b.textContent).join() === 'Budget,Notes' && document.querySelector('td[colspan="2"]').textContent === 'TRUE'`), 'with its visible sheets and merged cells');
    await sheet.ask(`document.querySelectorAll('.tabs button')[1].click()`);
    await until(() => sheet.ask(`document.getElementById('view').innerText.includes('Second sheet')`), 'the second sheet did not open');
    await shot('sheet-desktop');
    const csv = await preview('data.csv');
    check(await csv.ask(`[...document.querySelectorAll('tbody tr')].map(r => [...r.children].slice(1).map(c => c.textContent).join('|')).join('/')`) === 'name|note|amount/Ada|one; "two"|1.5/Bob|<b>bold</b>|20', 'a CSV shows as a table');

    const deck = await preview('slides.pptx');
    check(await deck.ask(`document.querySelectorAll('.slide').length === 3 && document.querySelector('.slide').innerText.includes('Quarterly results') && !document.querySelector('.slide').innerText.includes('Click to add')`), 'a PPTX shows its slides, without the layout’s hints', deck.text);
    check(await deck.ask(`(() => { const one = document.querySelector('.slide'), title = [...one.querySelectorAll('.line span')].find(s => s.textContent === 'Quarterly results'), look = getComputedStyle(title); return [...one.querySelectorAll('.mark')].map(m => m.textContent).join() === '•,–,1.,2.' && look.color === 'rgb(31, 58, 95)' && /Cambria/.test(look.fontFamily) && getComputedStyle(one.querySelector('td')).backgroundColor === 'rgb(47, 109, 181)' && one.querySelectorAll('td').length === 6 && [...one.querySelectorAll('span')].some(s => s.textContent === 'up' && s.style.fontWeight === '700') && one.querySelector('[role="img"][aria-label="A dot"] image').getAttribute('href').startsWith('blob:'); })()`), 'with the styles, table and images of its design');
    check(await deck.ask(`(() => { const s = document.querySelector('.slide').getBoundingClientRect(), t = document.querySelector('.stage').getBoundingClientRect(); return Math.abs(s.width - t.width) < 2 && Math.abs(s.height - t.height) < 2 && Math.abs(s.width / s.height - 16 / 9) < .01; })()`), 'as wide as the page');
    await shot('slides-desktop');
    await deck.ask(`document.querySelectorAll('.slide')[1].scrollIntoView()`);
    await until(() => deck.ask(`document.querySelectorAll('.slide')[1].querySelectorAll('[aria-label="Chart: Sales"]').length === 3 && document.querySelectorAll('.slide')[1].querySelectorAll('rect').length >= 8`), 'its charts were not drawn');
    await shot('slides-charts');
    await deck.ask(`document.querySelectorAll('.slide')[2].scrollIntoView()`);
    await until(() => deck.ask(`document.querySelectorAll('.slide')[2].innerText.includes('Still readable')`), 'the last slide was not drawn');
    check(await deck.ask(`(() => { const last = document.querySelectorAll('.slide')[2]; return last.innerText.includes('<script>parent.postMessage') && last.innerText.includes('Linked image, not loaded') && !document.querySelector('#view script, #view a, #view img, #view iframe, #view [onerror]') && ![...last.querySelectorAll('*')].some(n => /url\\((?!"?#)/i.test(n.getAttribute('style') ?? '') || [...n.attributes].some(a => /^(src|.*href)$/i.test(a.name) && !/^(blob:|#)/.test(a.value))) && !performance.getEntriesByType('resource').some(r => /^http/.test(r.name)); })()`), 'a hostile slide is shown as plain text, and loads nothing');
    check((await preview('empty.pptx')).text.includes('no slides'), 'a PPTX without slides says so');

    if (hasPdf) {
      const doc = await preview('paper.pdf');
      const drawn = view => until(() => view.ask(`(() => { const c = document.querySelector('canvas'); if (!c) return false; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let ink = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 128) ink++; return ink > 200; })()`), 'the PDF page stayed blank');
      check(await drawn(doc) && await doc.ask(`document.querySelectorAll('.page').length === 2 && document.querySelector('.page').matches('.light') && getComputedStyle(document.querySelector('.leaf')).mixBlendMode === 'screen'`), 'a PDF is drawn');
      check(await doc.ask(`(() => { const s = document.createElement('script'); s.textContent = 'window.ran = 1'; document.body.append(s); let evaluated = true; try { (0, eval)('1'); } catch { evaluated = false; } return window.ran === undefined && !evaluated; })()`), 'and its page runs no more scripts either');
      check(await drawn(await preview('scan.pdf')), 'a scanned PDF is drawn');
      check((await preview('locked.pdf')).text.includes('password-protected'), 'a PDF with a password says so');
      await shot('pdf-desktop');
    } else console.log('--  PDF.js is not installed: PDF previews not tested');

    await run(`await ${card('page.html')}.open()`);
    await until(async () => { for (const f of frames()) if (await within(f.executeJavaScript(`document.querySelector('h1')?.textContent === 'A page' && document.body.textContent.includes('script ran')`), 'page', 1000).catch(() => false)) return true; }, 'the HTML preview did not load');
    await run(`await ${card('pixel.png')}.open()`);
    check(await run(`const open = $('image-viewer').open && $('image-viewer').querySelector('img').naturalWidth === 1; $('image-viewer').close(); return open`), 'an image opens in the image viewer');

    // A link in the answer opens the same kind of card; one already there is used.
    const count = () => run(`return document.querySelectorAll('.file-card').length`), before = await count();
    await run(`[...document.querySelectorAll('.message.assistant a.file-link')].find(a => a.textContent.includes('long.csv')).click()`);
    await until(async () => await count() === before + 1, 'a link did not open a card');
    await until(async () => { for (const f of frames()) if (await within(f.executeJavaScript(`document.body.innerText.includes('first 2,000 of 3,001 rows')`), 'page', 1000).catch(() => false)) return true; }, 'a long CSV did not say it was cut');
    check(await run(`return [...document.querySelectorAll('.message.assistant a.file-link')].some(a => a.textContent === 'app/Quarterly report.docx')`), 'a file name with a space is a link');
    await run(`${card('Quarterly report.docx')}.querySelector('.file-main').click(); ${card('Quarterly report.docx')}.querySelector('.file-main').click()`);

    // Saving: the address in the ticket gives the file, as a download and nothing else.
    const id = await run(`return (await new Promise((done, fail) => { const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { HTMLAnchorElement.prototype.click = click; done(this.href); }; ${card('hostile.docx')}.querySelector('.file-save').click(); setTimeout(fail, 5000); })).split('/').pop()`);
    const saved = await fetch(base + '/download/' + id);
    check(saved.ok && saved.headers.get('content-disposition').includes('hostile.docx') && Buffer.from(await saved.arrayBuffer()).equals(readFileSync(join(folder, 'hostile.docx'))), 'Download gives the file');
    check((await fetch(base + '/download/' + randomUUID())).status === 404 && (await fetch(base + '/download/../server.cjs')).status === 404, 'other download addresses give nothing');

    // Beside the chat, at a width you can drag; full where there is no room; gone with the chat it is from.
    await run(`fileViewer.close(); await ${card('budget.xlsx')}.open()`);
    const sides = () => run(`const v = fileViewer.el.getBoundingClientRect(), m = document.querySelector('.main').getBoundingClientRect(); return { chat: Math.round(m.width), file: Math.round(v.width), apart: m.right <= v.left + 1, end: Math.round(v.right) === innerWidth, full: document.body.classList.contains('file-full'), marked: ${card('budget.xlsx')}.matches('.shown') }`);
    const halves = await sides();
    check(halves.apart && halves.end && !halves.full && halves.marked && Math.abs(halves.chat - halves.file) <= 8, 'a file opens beside the chat', halves);
    await shot('beside');
    await run(`document.querySelector('.file-resize').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    check((await sides()).file === halves.file - 16 && await run(`return localStorage.getItem('fileWidth') === '${halves.file - 16}'`), 'and can be made narrower');
    await run(`document.querySelector('.file-resize').dispatchEvent(new MouseEvent('dblclick'))`);
    check((await sides()).file === halves.file && await run(`return localStorage.getItem('fileWidth') === null`), 'and reset');
    win.setContentSize(800, 700);
    await until(async () => (await sides()).full, 'a file did not take a small window whole');
    win.setContentSize(1080, 800);
    await until(async () => !(await sides()).full, 'a file did not go back beside the chat');
    await run(`showView('usage')`);
    await until(() => run(`return fileViewer.el.hidden && !${card('budget.xlsx')}.matches('.shown')`), 'a file stayed open outside its chat');
    await run(`showView(null)`);

    // A phone.
    win.setContentSize(375, 780);
    await wait(500);
    for (const [name, label] of [['Quarterly report.docx', 'word'], ['budget.xlsx', 'sheet'], ['slides.pptx', 'slides'], ...(hasPdf ? [['paper.pdf', 'pdf']] : [])]) {
      await run(`fileViewer.close(); await ${card(name)}.open()`);
      await wait(700);
      const fit = await run(`const box = e => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round).join(); }, v = fileViewer.el;
        return { all: box(v), wide: innerWidth, tall: innerHeight, page: document.documentElement.scrollWidth, file: v.querySelector('iframe').offsetHeight, name: v.querySelector('.file-name').textContent, buttons: Math.min(...[...v.querySelectorAll('.file-viewer-close, .file-viewer-save')].map(b => b.offsetHeight)) }`);
      check(fit.all === '0,0,375,' + fit.tall && fit.page <= 375 && fit.file > fit.tall - 60 && fit.name === name && fit.buttons >= 36, 'a ' + label + ' fills a phone’s screen', fit);
      await shot(label + '-phone');
      await run(label === 'word' ? `fileViewer.el.querySelector('.file-viewer-close').click()` : 'if (!textureBack()) throw Error("back")');
      await until(() => run(`return fileViewer.el.hidden && !fileViewer.el.querySelector('iframe')`), (label === 'word' ? 'Close' : 'Back') + ' did not close the ' + label);
    }
    await run(`document.querySelector('.file-cards').scrollIntoView()`);
    await shot('cards-phone');
    check(await run('return hostile') === 0, 'nothing in a file ran');
    check(!requests.length, 'nothing was asked of the network', requests);
    console.log('File cards test passed');
  } finally { server.kill(); }
}
app.whenReady().then(() => within(main(), 'the whole test', 55_000)).then(() => 0, error => { console.error(error.message); return 1; })
  .then(async code => { await wait(300); rmSync(root, { recursive: true, force: true }); app.exit(code); });
