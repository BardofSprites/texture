// Shows a document inside a preview page (an artifact: sandboxed, offline, with no way to reach Texture). The page is
// made in file-cards.js; files.cjs puts this script and the file itself in it.
//
// The file can come from anyone. Nothing in it is ever treated as HTML: elements are made one by one, with its text set
// as text, so there is no markup to sanitise. Before the file is read, the page also gives up running any more scripts
// (see lock). Macros, embedded objects and linked (remote) content are left out. Everything unpacked is counted, so a
// small file that unpacks to gigabytes stops early.
(() => {
  const LIMITS = { entries: 10_000, part: 30e6, image: 15e6, total: 120e6, nodes: 150_000, rows: 2000, columns: 100, pages: 500 };
  class Problem extends Error {}
  const damaged = () => new Problem('This file is damaged and can’t be shown.');
  const tooBig = () => new Problem('This file is too large to show here once unpacked.');
  const el = (tag, className, ...children) => { const node = document.createElement(tag); if (className) node.className = className; node.append(...children); return node; };
  const view = () => document.getElementById('view');
  const say = text => view().replaceChildren(el('p', 'say', text));
  const note = text => el('p', 'note', text);
  const count = n => n.toLocaleString('en-US');

  function lock(scripts) {
    const policy = document.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = "script-src " + scripts + "; connect-src 'none'; img-src data: blob:; font-src data: blob:; frame-src 'none'; object-src 'none'; form-action 'none'";
    document.head.append(policy);
  }

  // ---- Zip (what DOCX and XLSX files are). Names in it are only looked up, never used as paths.
  function openZip(bytes) {
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let end = bytes.length - 22;
    const last = Math.max(0, end - 65_535);
    while (end >= last && !(end >= 0 && data.getUint32(end, true) === 0x06054b50)) end--;
    if (end < last || end < 0) throw damaged();
    const entries = data.getUint16(end + 10, true);
    if (entries > LIMITS.entries) throw tooBig();
    const files = new Map(), text = new TextDecoder();
    let at = data.getUint32(end + 16, true), total = 0;
    try {
      for (let i = 0; i < entries; i++) {
        if (data.getUint32(at, true) !== 0x02014b50) throw damaged();
        const nameLength = data.getUint16(at + 28, true);
        const name = text.decode(bytes.subarray(at + 46, at + 46 + nameLength)).replace(/\\/g, '/');
        const file = { encrypted: data.getUint16(at + 8, true) & 1, method: data.getUint16(at + 10, true), size: data.getUint32(at + 20, true), at: data.getUint32(at + 42, true) };
        // A name that points out of the archive has no business in a document.
        if (!name.startsWith('/') && !name.split('/').includes('..') && !files.has(name.toLowerCase())) files.set(name.toLowerCase(), file);
        at += 46 + nameLength + data.getUint16(at + 30, true) + data.getUint16(at + 32, true);
      }
    } catch (error) { throw error instanceof Problem ? error : damaged(); }
    // One file's bytes, or null when it isn't there.
    async function read(name, limit = LIMITS.part) {
      const file = files.get(name.toLowerCase());
      if (!file) return null;
      if (file.encrypted) throw new Problem('This file is password-protected.');
      if (file.at + 30 > bytes.length || data.getUint32(file.at, true) !== 0x04034b50) throw damaged();
      const from = file.at + 30 + data.getUint16(file.at + 26, true) + data.getUint16(file.at + 28, true);
      if (from + file.size > bytes.length) throw damaged();
      const packed = bytes.subarray(from, from + file.size);
      const add = size => { total += size; if (total > LIMITS.total) throw tooBig(); };
      if (file.method === 0) { if (packed.length > limit) throw tooBig(); add(packed.length); return packed; }
      if (file.method !== 8) throw damaged();
      const reader = new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      const chunks = [];
      let size = 0;
      try {
        for (let part; !(part = await reader.read()).done;) {
          size += part.value.length;
          if (size > limit) throw tooBig();
          add(part.value.length);
          chunks.push(part.value);
        }
      } catch (error) { reader.cancel().catch(() => {}); throw error instanceof Problem ? error : damaged(); }
      const out = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
      return out;
    }
    async function xml(name) {
      const part = await read(name);
      if (!part) return null;
      const source = decode(part);
      if (/<!(?:DOCTYPE|ENTITY)/i.test(source)) throw damaged(); // Office never writes one; entities can blow up
      const parsed = new DOMParser().parseFromString(source, 'application/xml');
      if (parsed.getElementsByTagName('parsererror').length) throw damaged();
      return parsed.documentElement;
    }
    // A part's relationships: { id: { type, target (a name in the zip), external } }.
    async function links(name) {
      const slash = name.lastIndexOf('/') + 1, folder = name.slice(0, slash), out = {};
      const root = await xml(folder + '_rels/' + name.slice(slash) + '.rels');
      for (const link of root ? kids(root, 'Relationship') : []) {
        const external = link.getAttribute('TargetMode') === 'External', raw = link.getAttribute('Target') ?? '';
        const path = [];
        if (!external) for (const step of (raw.startsWith('/') ? raw.slice(1) : folder + raw).split('/')) { if (step === '..') path.pop(); else if (step && step !== '.') path.push(step); }
        out[link.getAttribute('Id')] = { type: (link.getAttribute('Type') ?? '').split('/').pop(), target: external ? raw : path.join('/'), external };
      }
      return out;
    }
    return { read, xml, links };
  }
  function decode(bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); }
  }
  // XML helpers, by local name: prefixes differ between the programs that write these files.
  const kids = (node, name) => node ? [...node.children].filter(child => child.localName === name) : [];
  const kid = (node, name) => { for (const child of node?.children ?? []) if (child.localName === name) return child; return null; };
  const find = (node, name) => node?.getElementsByTagNameNS('*', name)[0] ?? null;
  const attr = (node, name) => { for (const a of node?.attributes ?? []) if (a.localName === name) return a.value; return null; };
  const val = (node, name) => attr(kid(node, name), 'val');
  const isOn = (node, name) => { const found = kid(node, name); return found ? !['0', 'false', 'off', 'none'].includes(attr(found, 'val') ?? '1') : undefined; };
  const color = text => /^[0-9a-f]{6}$/i.test(text ?? '') ? '#' + text : null;
  const twips = text => { const n = Number(text); return Number.isFinite(n) ? n / 15 : 0; }; // to px
  async function mainPart(zip, type, fallback) {
    return Object.values(await zip.links('')).find(link => link.type === type && !link.external)?.target ?? fallback;
  }

  // ---- Word
  const imageTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml' };
  const highlights = { yellow: '#ffff00', green: '#00ff00', cyan: '#00ffff', magenta: '#ff00ff', blue: '#9db8ff', red: '#ff9d9d', lightGray: '#d3d3d3', darkGray: '#a9a9a9', darkYellow: '#d6c25c' };
  function runStyle(props) {
    if (!props) return {};
    const out = {}, size = Number(val(props, 'sz'));
    for (const [key, name] of [['b', 'b'], ['i', 'i'], ['strike', 'strike'], ['caps', 'caps'], ['hidden', 'vanish']]) { const on = isOn(props, name); if (on !== undefined) out[key] = on; }
    const under = val(props, 'u'); if (under) out.u = under !== 'none';
    if (size > 0) out.size = Math.min(size / 2, 96);
    const ink = color(val(props, 'color')); if (ink) out.color = ink;
    const back = highlights[val(props, 'highlight')] ?? color(attr(kid(props, 'shd'), 'fill')); if (back) out.back = back;
    const raised = val(props, 'vertAlign'); if (raised) out.raised = raised;
    return out;
  }
  function paragraphStyle(props) {
    if (!props) return {};
    const out = {}, indent = kid(props, 'ind'), numbered = kid(props, 'numPr'), level = val(props, 'outlineLvl');
    const align = { center: 'center', right: 'right', end: 'right', both: 'justify', left: 'left', start: 'left' }[val(props, 'jc')];
    if (align) out.align = align;
    if (indent) out.indent = Math.min(Math.max(twips(attr(indent, 'left') ?? attr(indent, 'start')), 0), 400);
    if (numbered) out.number = { ...(val(numbered, 'numId') != null ? { id: val(numbered, 'numId') } : {}), ...(val(numbered, 'ilvl') != null ? { level: Number(val(numbered, 'ilvl')) || 0 } : {}) };
    if (level != null) out.outline = Number(level);
    return out;
  }
  const roman = n => { let out = ''; for (const [v, s] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]) while (n >= v && out.length < 20) { out += s; n -= v; } return out; };
  const letters = n => String.fromCharCode(97 + (n - 1) % 26).repeat(Math.min(Math.ceil(n / 26), 5));
  const numerals = { lowerLetter: letters, upperLetter: n => letters(n).toUpperCase(), lowerRoman: roman, upperRoman: n => roman(n).toUpperCase(), decimalZero: n => String(n).padStart(2, '0'), none: () => '' };

  async function word(bytes) {
    const zip = openZip(bytes);
    const part = await mainPart(zip, 'officeDocument', 'word/document.xml');
    const body = kid(await zip.xml(part), 'body');
    if (!body) throw damaged();
    const links = await zip.links(part);
    const linked = async type => { const link = Object.values(links).find(l => l.type === type && !l.external); return link ? zip.xml(link.target).catch(() => null) : null; };
    const [styleSheet, numbering, footnotes] = [await linked('styles'), await linked('numbering'), await linked('footnotes')];

    const styles = new Map();
    let normal;
    for (const style of kids(styleSheet, 'style')) {
      const id = attr(style, 'styleId');
      styles.set(id, { name: (val(style, 'name') ?? '').toLowerCase(), base: val(style, 'basedOn'), run: runStyle(kid(style, 'rPr')), paragraph: paragraphStyle(kid(style, 'pPr')) });
      if (attr(style, 'type') === 'paragraph' && attr(style, 'default') === '1') normal = id;
    }
    const defaults = runStyle(kid(kid(kid(styleSheet, 'docDefaults'), 'rPrDefault'), 'rPr'));
    // A style with what it is based on: { run, paragraph, heading }.
    const styled = id => {
      const chain = [], seen = new Set();
      for (let at = id; at && styles.has(at) && !seen.has(at); at = styles.get(at).base) { seen.add(at); chain.unshift(styles.get(at)); }
      const out = { run: {}, paragraph: {}, heading: 0 };
      for (const s of chain) {
        Object.assign(out.run, s.run);
        Object.assign(out.paragraph, s.paragraph, s.paragraph.number ? { number: { ...out.paragraph.number, ...s.paragraph.number } } : {});
        const heading = /^heading (\d)$/.exec(s.name);
        if (heading) out.heading = Number(heading[1]); else if (s.name === 'title') out.heading = 1;
      }
      return out;
    };

    const abstracts = new Map(kids(numbering, 'abstractNum').map(a => [attr(a, 'abstractNumId'), new Map(kids(a, 'lvl').map(l => [Number(attr(l, 'ilvl')),
      { format: val(l, 'numFmt') ?? 'decimal', text: val(l, 'lvlText') ?? '', start: Number(val(l, 'start') ?? 1) || 0, indent: paragraphStyle(kid(l, 'pPr')).indent }]))]));
    const lists = new Map(kids(numbering, 'num').map(n => [attr(n, 'numId'), val(n, 'abstractNumId')]));
    const counters = new Map();
    function listLabel({ id, level = 0 }) {
      const abstract = lists.get(id), levels = abstracts.get(abstract), at = levels?.get(level);
      if (!at) return null;
      const counts = counters.get(abstract) ?? []; counters.set(abstract, counts);
      counts[level] = (counts[level] ?? at.start - 1) + 1;
      counts.length = level + 1;
      const text = at.format === 'bullet' ? ['•', '◦', '▪'][level % 3]
        : at.text.slice(0, 60).replace(/%(\d)/g, (_, n) => { const l = levels.get(n - 1), c = counts[n - 1] ?? l?.start ?? 1; return (numerals[l?.format] ?? String)(c); });
      return { text, indent: at.indent ?? 24 * (level + 1) };
    }

    let nodes = 0, cut = false, depth = 0;
    const room = () => { if (++nodes > LIMITS.nodes) cut = true; return !cut; };
    const notes = [];
    async function picture(id, box) {
      const link = links[id];
      if (!link) return null;
      if (link.external) return el('span', 'missing', 'Linked image, not loaded');
      const type = imageTypes[link.target.split('.').pop().toLowerCase()];
      const data = type && await zip.read(link.target, LIMITS.image).catch(error => { if (/large/.test(error.message)) return null; throw error; });
      if (!data) return el('span', 'missing', 'Image');
      const img = el('img');
      img.src = URL.createObjectURL(new Blob([data], { type }));
      img.alt = '';
      if (box > 0) img.style.width = Math.min(box, 2000) + 'px';
      return img;
    }
    // A file's own colors are kept as variables: the page's style adapts them to a dark theme. White is just paper.
    const shade = (node, fill) => { if (!/^#f{6}$/i.test(fill)) { node.style.setProperty('--fill', fill); node.classList.add('fill'); } };
    function format(node, style) {
      const css = node.style;
      if (style.b !== undefined) css.fontWeight = style.b ? '700' : '400';
      if (style.i) css.fontStyle = 'italic';
      if (style.u || style.strike) css.textDecoration = [style.u && 'underline', style.strike && 'line-through'].filter(Boolean).join(' ');
      if (style.caps) css.textTransform = 'uppercase';
      if (style.size) css.fontSize = style.size + 'pt';
      if (style.color) { css.setProperty('--ink', style.color); node.classList.add('ink'); }
      if (style.back) shade(node, style.back);
      if (style.raised === 'superscript' || style.raised === 'subscript') { css.verticalAlign = style.raised.slice(0, -6); css.fontSize = '.75em'; }
    }
    // What is in a paragraph: runs, and what wraps them. looks: the paragraph's own run style.
    async function inline(parent, out, looks) {
      if (depth > 40) return;
      depth++;
      for (const node of parent.children) {
        if (!room()) break;
        switch (node.localName) {
          case 'r': {
            const props = kid(node, 'rPr'), style = { ...looks, ...(props ? { ...styled(val(props, 'rStyle')).run, ...runStyle(props) } : {}) };
            if (style.hidden) break;
            const span = el('span');
            format(span, style);
            await run(node, span);
            if (span.childNodes.length) out.append(span);
            break;
          }
          case 'hyperlink': {
            const link = links[attr(node, 'id')], a = el('span', 'link');
            if (link?.external) a.title = link.target.slice(0, 500);
            await inline(node, a, looks);
            out.append(a);
            break;
          }
          case 'ins': case 'smartTag': case 'sdtContent': case 'fldSimple': case 'moveTo': case 'customXml': case 'dir': case 'bdo': await inline(node, out, looks); break;
          case 'sdt': await inline(kid(node, 'sdtContent') ?? node, out, looks); break;
          case 'oMath': case 'oMathPara': out.append(el('i', '', [...node.getElementsByTagNameNS('*', 't')].map(t => t.textContent).join(''))); break;
        }
      }
      depth--;
    }
    async function run(node, out) {
      for (const piece of node.children) {
        if (!room()) return;
        switch (piece.localName) {
          case 't': out.append(piece.textContent); break;
          case 'tab': case 'ptab': out.append('\u2003'); break;
          case 'br': case 'cr': out.append(attr(piece, 'type') === 'page' ? el('span', 'page-break') : el('br')); break;
          case 'noBreakHyphen': out.append('\u2011'); break;
          case 'footnoteReference': {
            const id = attr(piece, 'id'), found = kids(footnotes, 'footnote').find(f => attr(f, 'id') === id);
            if (found && notes.length < 500) { notes.push(found); out.append(el('sup', '', String(notes.length))); }
            break;
          }
          case 'AlternateContent': await run(kid(piece, 'Choice') ?? kid(piece, 'Fallback') ?? piece, out); break;
          case 'drawing': case 'pict': case 'object': {
            const box = find(piece, 'txbxContent');
            if (box) { if (depth < 20) { depth++; const inner = el('span', 'box'); await blocks(box, inner); out.append(inner); depth--; } break; }
            const blip = find(piece, 'blip') ?? find(piece, 'imagedata');
            const extent = find(piece, 'extent');
            const img = blip && await picture(attr(blip, 'embed') ?? attr(blip, 'id') ?? attr(blip, 'link'), Number(attr(extent, 'cx')) / 9525);
            if (img) out.append(img);
            else if (find(piece, 'chart')) out.append(el('span', 'missing', 'Chart'));
            break;
          }
        }
      }
    }
    async function paragraph(node) {
      const props = kid(node, 'pPr'), base = styled(val(props, 'pStyle') ?? normal), own = paragraphStyle(props);
      const layout = { ...base.paragraph, ...own }, number = { ...base.paragraph.number, ...own.number };
      const heading = base.heading || (own.outline >= 0 && own.outline < 6 ? own.outline + 1 : 0);
      const out = el(heading ? 'h' + Math.min(heading, 6) : 'p');
      if (layout.align) out.style.textAlign = layout.align;
      const label = number.id && number.id !== '0' ? listLabel(number) : null;
      const indent = own.indent ?? label?.indent ?? layout.indent;
      if (indent) out.style.marginLeft = indent + 'px';
      if (label) { out.classList.add('item'); out.append(el('span', 'label', label.text + ' ')); }
      await inline(node, out, { ...(heading ? {} : defaults), ...base.run });
      if (!out.childNodes.length) out.append(el('br'));
      return out;
    }
    async function table(node) {
      const out = el('table'), open = []; // open: by column, the cell a merge goes on in
      for (const row of kids(node, 'tr')) {
        if (!room()) break;
        const tr = el('tr');
        let column = 0;
        for (const cell of row.children) {
          const from = cell.localName === 'sdt' ? find(cell, 'tc') : cell;
          if (from?.localName !== 'tc' || !room()) continue;
          const props = kid(from, 'tcPr'), span = Math.min(Math.max(Number(val(props, 'gridSpan')) || 1, 1), 100), merge = kid(props, 'vMerge');
          if (merge && attr(merge, 'val') !== 'restart' && open[column]) open[column].rowSpan++;
          else {
            const td = el('td');
            if (span > 1) td.colSpan = span;
            const fill = color(attr(kid(props, 'shd'), 'fill'));
            if (fill) shade(td, fill);
            await blocks(from, td);
            tr.append(td);
            open[column] = merge ? td : null;
          }
          column += span;
        }
        out.append(tr);
      }
      return el('div', 'wide', out);
    }
    async function blocks(parent, out) {
      if (depth > 40) return;
      depth++;
      for (const node of parent.children) {
        if (!room()) break;
        if (node.localName === 'p') out.append(await paragraph(node));
        else if (node.localName === 'tbl') out.append(await table(node));
        else if (['sdt', 'sdtContent', 'customXml', 'ins', 'moveTo'].includes(node.localName)) await blocks(kid(node, 'sdtContent') ?? node, out);
      }
      depth--;
    }
    const page = el('article', 'word');
    await blocks(body, page);
    if (notes.length) {
      const list = el('ol', 'footnotes');
      for (const n of notes) { const li = el('li'); await blocks(n, li); list.append(li); }
      page.append(list);
    }
    view().replaceChildren(page);
    if (cut) view().append(note('Only the beginning is shown.'));
  }

  // ---- Tables: rows of cells ({ text, right, bold, formula }), as a grid with column letters and row numbers.
  const columnName = n => { let out = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + (n - 1) % 26) + out; return out; };
  function grid(rows, { merges = [], total = rows.length, columns } = {}) {
    const width = Math.min(rows.reduce((most, row) => Math.max(most, row?.length ?? 0), 0), LIMITS.columns);
    columns ??= rows.reduce((most, row) => Math.max(most, row?.length ?? 0), 0);
    if (!width) return el('div', 'say', 'Nothing in here.');
    const hidden = new Set(), spans = new Map();
    for (const { row, column, rows: down, columns: across } of merges) {
      if (row >= rows.length || column >= width) continue;
      const h = Math.min(down, rows.length - row), w = Math.min(across, width - column);
      spans.set(row + ',' + column, [h, w]);
      for (let r = row; r < row + h; r++) for (let c = column; c < column + w; c++) if (r !== row || c !== column) hidden.add(r + ',' + c);
    }
    const head = el('tr', '', el('th'));
    for (let c = 0; c < width; c++) head.append(el('th', '', columnName(c)));
    const table = el('table', 'grid', el('thead', '', head)), body = el('tbody');
    for (let r = 0; r < rows.length; r++) {
      const tr = el('tr', '', el('th', '', String(r + 1)));
      for (let c = 0; c < width; c++) {
        const at = r + ',' + c;
        if (hidden.has(at)) continue;
        const cell = rows[r]?.[c], td = el('td', '', cell?.text ?? '');
        if (cell?.right) td.classList.add('right');
        if (cell?.bold) td.classList.add('bold');
        if (cell?.formula) { td.classList.add('formula'); td.title = 'Not calculated yet'; }
        if (cell?.text?.length > 40) td.title ||= cell.text.slice(0, 2000);
        const span = spans.get(at);
        if (span) [td.rowSpan, td.colSpan] = span;
        tr.append(td);
      }
      body.append(tr);
    }
    table.append(body);
    const box = el('div', '', el('div', 'sheet', table));
    if (total > rows.length || columns > width) box.append(note([total > rows.length && 'the first ' + count(rows.length) + ' of ' + count(total) + ' rows', columns > width && 'the first ' + width + ' of ' + count(columns) + ' columns']
      .filter(Boolean).join(' and ').replace(/^t/, 'T') + ' are shown.'));
    return box;
  }

  // ---- Excel. Values are shown as Excel saved them; nothing is calculated.
  const builtinDates = { 14: 'date', 15: 'date', 16: 'date', 17: 'date', 18: 'time', 19: 'time', 20: 'time', 21: 'time', 22: 'both', 45: 'time', 46: 'time', 47: 'time' };
  function numberFormat(id, code) {
    if (builtinDates[id]) return { date: builtinDates[id] };
    code ??= { 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 37: '#,##0', 38: '#,##0', 39: '#,##0.00', 40: '#,##0.00', 48: '0.0E+0' }[id];
    if (!code || /^general$/i.test(code)) return {};
    const first = code.split(';')[0], bare = first.replace(/"[^"]*"|\\.|\[[^\]]*\]|[_*]./g, '');
    const day = /[yd]/i.test(bare), hour = /[hs]/i.test(bare);
    if (day || hour || /m{3,}/i.test(bare)) return { date: hour ? (day ? 'both' : 'time') : 'date' };
    if (!/[0#]/.test(bare)) return {};
    const text = first.replace(/\[\$([^\]-]*)[^\]]*\]/g, '"$1"').replace(/\[[^\]]*\]|[_*]./g, '').replace(/\\(.)/g, '"$1"');
    const plain = piece => piece.replace(/"/g, '').replace(/[#0,.?]/g, '').replace(/%|E\+?/gi, '');
    const digits = /[#0][#0,.?]*/.exec(text.replace(/"[^"]*"/g, m => '\u0001'.repeat(m.length)));
    return { decimals: (/\.([0#?]+)/.exec(bare)?.[1] ?? '').length, group: /[#0],[#0]/.test(bare), percent: bare.includes('%'), science: /E[+-]/i.test(bare),
      before: digits ? plain(text.slice(0, digits.index)) : '', after: digits ? plain(text.slice(digits.index + digits[0].length)).replace(/^[+-]/, '') : '' };
  }
  function showNumber(value, format, from1904) {
    if (!Number.isFinite(value)) return '';
    if (format.date) {
      const date = new Date(Math.round((value - (from1904 ? 24107 : value < 60 ? 25568 : 25569)) * 86_400) * 1000);
      if (Number.isNaN(date.getTime())) return String(value);
      const iso = date.toISOString(), time = iso.slice(11, iso.slice(17, 19) === '00' ? 16 : 19);
      return format.date === 'time' ? time : format.date === 'both' ? iso.slice(0, 10) + ' ' + time : iso.slice(0, 10);
    }
    if (format.decimals === undefined) return String(Number(value.toPrecision(12)));
    if (format.science) return value.toExponential(Math.min(format.decimals, 20)).toUpperCase();
    const places = Math.min(format.decimals, 20);
    const text = Math.abs(value * (format.percent ? 100 : 1)).toLocaleString('en-US', { minimumFractionDigits: places, maximumFractionDigits: places, useGrouping: format.group });
    return (value < 0 && /[1-9]/.test(text) ? '-' : '') + format.before + text + (format.percent ? '%' : '') + format.after;
  }
  const cellAt = ref => { const m = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/.exec(ref ?? ''); return m && { row: m[2] - 1, column: [...m[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 }; };
  const plainText = node => [...(node?.children ?? [])].map(child => child.localName === 't' ? child.textContent : child.localName === 'r' ? plainText(child) : '').join('');

  async function sheet(bytes) {
    const zip = openZip(bytes), part = await mainPart(zip, 'officeDocument', 'xl/workbook.xml');
    const book = await zip.xml(part);
    if (!book) throw damaged();
    const links = await zip.links(part), target = type => Object.values(links).find(l => l.type === type && !l.external)?.target;
    const from1904 = ['1', 'true'].includes(attr(kid(book, 'workbookPr'), 'date1904'));
    const sheets = kids(kid(book, 'sheets'), 'sheet').filter(s => !attr(s, 'state') || attr(s, 'state') === 'visible')
      .map(s => ({ name: attr(s, 'name') ?? 'Sheet', part: links[s.getAttribute('r:id') ?? attr(s, 'id')]?.target })).slice(0, 200);
    if (!sheets.length) throw damaged();
    const strings = kids(target('sharedStrings') && await zip.xml(target('sharedStrings')), 'si').map(plainText);
    const looks = target('styles') && await zip.xml(target('styles'));
    const codes = new Map(kids(kid(looks, 'numFmts'), 'numFmt').map(f => [attr(f, 'numFmtId'), attr(f, 'formatCode')]));
    const bold = kids(kid(looks, 'fonts'), 'font').map(f => isOn(f, 'b') === true);
    const formats = kids(kid(looks, 'cellXfs'), 'xf').map(xf => ({ ...numberFormat(attr(xf, 'numFmtId'), codes.get(attr(xf, 'numFmtId'))), bold: bold[attr(xf, 'fontId')] }));

    async function draw({ part }) {
      const root = part && await zip.xml(part);
      if (!root) return el('div', 'say', 'This sheet has no cells to show.');
      const rows = [];
      let next = 0, total = 0, columns = 0;
      for (const row of kids(kid(root, 'sheetData'), 'row')) {
        const r = attr(row, 'r') ? attr(row, 'r') - 1 : next;
        if (!(r >= 0)) continue;
        next = r + 1; total = Math.max(total, next);
        if (r >= LIMITS.rows) continue;
        const cells = rows[r] = [];
        let c = -1;
        for (const cell of row.children) {
          if (cell.localName !== 'c') continue;
          c = cellAt(attr(cell, 'r'))?.column ?? c + 1;
          columns = Math.max(columns, c + 1);
          if (c >= LIMITS.columns) continue;
          const type = attr(cell, 't') ?? 'n', raw = kid(cell, 'v')?.textContent, format = formats[attr(cell, 's')] ?? {}, formula = kid(cell, 'f')?.textContent;
          const out = { bold: format.bold };
          if (type === 'inlineStr') out.text = plainText(kid(cell, 'is'));
          else if (raw == null || raw === '') { if (!formula) continue; out.text = '=' + formula; out.formula = true; }
          else if (type === 's') out.text = strings[raw] ?? '';
          else if (type === 'b') out.text = raw === '1' ? 'TRUE' : 'FALSE';
          else if (type === 'n') { out.text = showNumber(Number(raw), format, from1904); out.right = true; }
          else out.text = raw;
          if (out.text.length > 5000) out.text = out.text.slice(0, 5000) + '…';
          cells[c] = out;
        }
      }
      for (let r = 0; r < rows.length; r++) rows[r] ??= [];
      const merges = kids(kid(root, 'mergeCells'), 'mergeCell').slice(0, 5000).map(m => {
        const [a, b] = (attr(m, 'ref') ?? '').split(':').map(cellAt);
        return a && b ? { ...a, rows: b.row - a.row + 1, columns: b.column - a.column + 1 } : null;
      }).filter(m => m && m.rows > 0 && m.columns > 0);
      return grid(rows, { merges, total, columns });
    }
    const box = el('div'), tabs = el('div', 'tabs');
    tabs.setAttribute('role', 'tablist');
    let wanted;
    const pick = async (s, tab) => {
      wanted = s;
      for (const t of tabs.children) t.setAttribute('aria-selected', String(t === tab));
      let drawn;
      try { drawn = s.drawn ??= await draw(s); } catch (error) { drawn = el('div', 'say', error instanceof Problem ? error.message : damaged().message); }
      if (wanted === s) box.replaceChildren(drawn);
    };
    for (const s of sheets) {
      const tab = el('button', '', s.name);
      tab.type = 'button'; tab.setAttribute('role', 'tab');
      tab.onclick = () => pick(s, tab);
      tabs.append(tab);
    }
    await pick(sheets[0], tabs.firstChild);
    view().replaceChildren(...(sheets.length > 1 ? [tabs] : []), box);
  }

  // ---- CSV and TSV
  function csv(bytes) {
    const text = decode(bytes).replace(/^\ufeff/, ''), first = text.slice(0, 5000).split('\n')[0];
    const tally = mark => first.replace(/"[^"]*"/g, '').split(mark).length;
    const mark = ['\t', ';', '|', ','].reduce((best, m) => tally(m) > tally(best) ? m : best, ',');
    const rows = [];
    let row = [], cell = '', quoted = false, total = 0, columns = 0;
    const endCell = () => { if (rows.length < LIMITS.rows) row.push(cell); else row.length++; cell = ''; };
    const endRow = () => { endCell(); columns = Math.max(columns, row.length); total++; if (rows.length < LIMITS.rows) rows.push(row); row = []; };
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else if (c === '"' && !cell) quoted = true;
      else if (c === mark) endCell();
      else if (c === '\n') endRow();
      else if (c !== '\r') cell += c;
    }
    if (cell || row.length) endRow();
    view().replaceChildren(grid(rows.map(r => r.map(t => ({ text: t.length > 5000 ? t.slice(0, 5000) + '…' : t, right: /^-?[\d.,]*\d%?$/.test(t) }))), { total, columns }));
  }

  function fromBase64(text) {
    const binary = atob(text), bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  // A PDF's page is a picture, so the page's style recolors it for the theme when it is light paper. Its photos are laid
  // over it as they are; an image that is mostly white itself (a scan, a chart) goes with the paper.
  function mostlyLight(canvas, x = 0, y = 0, width = canvas.width, height = canvas.height) {
    const small = el('canvas'), size = small.width = small.height = 48, pen = small.getContext('2d', { willReadFrequently: true });
    pen.drawImage(canvas, x, y, width, height, 0, 0, size, size);
    const { data } = pen.getImageData(0, 0, size, size);
    let light = 0;
    for (let i = 0; i < data.length; i += 4) if (Math.min(data[i], data[i + 1], data[i + 2]) > 190) light++;
    return light > size * size * .55;
  }
  // places: three corners of each image, as shares of the page (PDF.js's imageCoordinates).
  function photos(canvas, places) {
    const { width, height } = canvas, found = [];
    for (let i = 0; i + 5 < places.length; i += 6) {
      const [ax, bx, cx] = [0, 2, 4].map(n => places[i + n] * width), [ay, by, cy] = [1, 3, 5].map(n => places[i + n] * height);
      const corners = [[ax, ay], [bx, by], [bx + cx - ax, by + cy - ay], [cx, cy]], xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
      const left = Math.max(0, Math.floor(Math.min(...xs))), top = Math.max(0, Math.floor(Math.min(...ys)));
      const w = Math.min(width, Math.ceil(Math.max(...xs))) - left, h = Math.min(height, Math.ceil(Math.max(...ys))) - top;
      if (w >= 12 && h >= 12) found.push({ corners, left, top, w, h });
    }
    let room = width * height * 1.5; // what the copies may take together
    return found.sort((a, b) => b.w * b.h - a.w * a.h).slice(0, 60).filter(p => (room -= p.w * p.h) > 0 && !mostlyLight(canvas, p.left, p.top, p.w, p.h)).map(({ corners, left, top, w, h }) => {
      const photo = el('canvas', 'photo'), pen = photo.getContext('2d');
      photo.width = w; photo.height = h;
      pen.beginPath(); for (const [x, y] of corners) pen.lineTo(x - left, y - top); pen.clip();
      pen.drawImage(canvas, left, top, w, h, 0, 0, w, h);
      Object.assign(photo.style, { left: left / width * 100 + '%', top: top / height * 100 + '%', width: w / width * 100 + '%', height: h / height * 100 + '%' });
      return photo;
    });
  }

  // ---- PDF, drawn by PDF.js. Its forms' scripts are not run (that part of PDF.js is not even here).
  async function pdf(bytes) {
    const lib = globalThis.pdfjsLib;
    if (!lib) throw new Problem('PDF previews are not available.');
    let doc;
    // Instead of fetching its extra files, PDF.js gets those that are in this page. The ones that aren't (tables for
    // some Chinese, Japanese and Korean fonts) are said to be missing.
    class InPage {
      async fetch({ kind, filename }) {
        const holder = document.getElementById(filename);
        if (holder && (kind === 'wasmUrl' || kind === 'standardFontDataUrl')) return fromBase64(holder.textContent);
        if (kind === 'cMapUrl' && !document.getElementById('missing-text')) { const say = note('Some of this file’s text can’t be shown here.'); say.id = 'missing-text'; view().prepend(say); }
        throw Error('Not included: ' + filename);
      }
    }
    try { doc = await lib.getDocument({ data: bytes, BinaryDataFactory: InPage, useWorkerFetch: false, enableXfa: false, disableAutoFetch: true, stopAtErrors: false, verbosity: 0 }).promise; }
    catch (error) { throw new Problem(error?.name === 'PasswordException' ? 'This file is password-protected.' : damaged().message); }
    const box = el('div', 'pdf'), pages = Math.min(doc.numPages, LIMITS.pages);
    const shape = page => { const { width, height } = page.getViewport({ scale: 1 }); return width + ' / ' + height; };
    const ratio = shape(await doc.getPage(1));
    const wanted = new Map(); // page box -> its drawing, while it is in view
    async function draw(sheet, number) {
      const job = {};
      wanted.set(sheet, job);
      try {
        const page = await doc.getPage(number);
        if (wanted.get(sheet) !== job) return;
        sheet.style.aspectRatio = shape(page);
        const plain = page.getViewport({ scale: 1 });
        // As sharp as the screen, but never a canvas big enough to run a phone out of memory.
        const scale = Math.min(sheet.clientWidth / plain.width * Math.min(devicePixelRatio || 1, 3), Math.sqrt(12e6 / (plain.width * plain.height)));
        const viewport = page.getViewport({ scale }), canvas = el('canvas');
        canvas.width = Math.max(1, Math.floor(viewport.width)); canvas.height = Math.max(1, Math.floor(viewport.height));
        canvas.className = 'leaf';
        job.task = page.render({ canvas, viewport, recordImages: true });
        await job.task.promise;
        if (wanted.get(sheet) !== job) return;
        const light = mostlyLight(canvas);
        sheet.classList.toggle('light', light);
        sheet.replaceChildren(canvas, ...(light ? photos(canvas, page.imageCoordinates ?? []) : []));
      } catch (error) { if (wanted.get(sheet) === job && error?.name !== 'RenderingCancelledException') sheet.replaceChildren(el('p', 'say', 'This page can’t be shown.')); }
    }
    const seen = new IntersectionObserver(changes => {
      for (const { target, isIntersecting } of changes) {
        if (isIntersecting) { if (!wanted.has(target)) draw(target, Number(target.dataset.page)); }
        else if (wanted.has(target)) { wanted.get(target).task?.cancel(); wanted.delete(target); target.replaceChildren(); }
      }
    }, { rootMargin: '400px' });
    for (let n = 1; n <= pages; n++) {
      const sheet = el('div', 'page');
      sheet.dataset.page = n; sheet.style.aspectRatio = ratio;
      sheet.setAttribute('role', 'img'); sheet.setAttribute('aria-label', 'Page ' + n + ' of ' + doc.numPages);
      box.append(sheet);
    }
    view().replaceChildren(box);
    if (doc.numPages > pages) view().append(note('The first ' + pages + ' of ' + count(doc.numPages) + ' pages are shown.'));
    for (const sheet of box.children) seen.observe(sheet);
  }

  // The app's theme, when it changes while the file is open (file-cards.js).
  addEventListener('message', event => {
    const theme = event.source === parent && event.data?.fileTheme;
    if (!theme) return;
    document.documentElement.dataset.mode = theme.mode;
    document.getElementById('theme').textContent = theme.css;
  });

  addEventListener('DOMContentLoaded', async () => {
    const holder = document.getElementById('texture-file'), kind = document.body.dataset.kind;
    try {
      const bytes = fromBase64(holder.textContent);
      holder.remove();
      // PDF.js's image decoders are WebAssembly; that alone stays allowed, and no script does.
      lock(kind === 'pdf' ? "'wasm-unsafe-eval'" : "'none'");
      await { word, sheet, csv, pdf }[kind](bytes);
    } catch (error) {
      if (!(error instanceof Problem)) console.error(error);
      say(error instanceof Problem ? error.message : damaged().message);
    }
    document.body.dataset.done = 'true';
  });
})();
