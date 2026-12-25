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

  // ---- Zip (what DOCX, PPTX and XLSX files are). Names in it are only looked up, never used as paths.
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
  // The picture in an old Windows drawing (EMF) that only holds one, as a BMP file; else null.
  function drawnPicture(bytes) {
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let at = 0, n = 0; at + 8 <= bytes.length && n < 100_000; n++) {
      const size = data.getUint32(at + 4, true);
      if (size < 8 || at + size > bytes.length) return null;
      if (data.getUint32(at, true) === 81 && size > 80) { // "stretch this bitmap": where its header and its pixels are
        const [info, infoSize, bits, bitsSize] = [48, 52, 56, 60].map(k => data.getUint32(at + k, true));
        if (info + infoSize > size || bits + bitsSize > size || infoSize < 40 || bitsSize < size * .5) return null;
        const out = new Uint8Array(14 + infoSize + bitsSize), head = new DataView(out.buffer);
        out.set([0x42, 0x4d]); head.setUint32(2, out.length, true); head.setUint32(10, 14 + infoSize, true);
        out.set(bytes.subarray(at + info, at + info + infoSize), 14); out.set(bytes.subarray(at + bits, at + bits + bitsSize), 14 + infoSize);
        return out;
      }
      at += size;
    }
    return null;
  }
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

  // ---- PowerPoint. Slides are drawn in their own size, in CSS pixels, and scaled to the page's width. Their colors are
  // their own design, so they stay as they are in a dark theme too. Animations, sound and video are left out.
  const SVG = 'http://www.w3.org/2000/svg';
  const draw = (tag, attributes = {}, ...children) => { const node = document.createElementNS(SVG, tag); for (const [name, value] of Object.entries(attributes)) if (value != null) node.setAttribute(name, value); node.append(...children); return node; };
  const px = value => { const n = Number(value); return Number.isFinite(n) ? n / 9525 : 0; };
  const share = (node, name, none = 0) => { const raw = attr(node, name); return raw == null || !Number.isFinite(parseFloat(raw)) ? none : raw.endsWith('%') ? parseFloat(raw) / 100 : Number(raw) / 100_000; };
  const fine = n => Math.round(n * 100) / 100;
  const flag = (node, name) => { const raw = attr(node, name); return raw == null ? undefined : raw === '1' || raw === 'true'; };

  // Colors, as [r, g, b, alpha].
  const pen = document.createElement('canvas').getContext('2d');
  const hex = text => /^[0-9a-f]{6}$/i.test(text ?? '') ? [0, 2, 4].map(i => parseInt(text.slice(i, i + 2), 16)).concat(1) : null;
  const css = c => c && 'rgb(' + c.slice(0, 3).map(Math.round).join(' ') + (c[3] < 1 ? ' / ' + fine(c[3]) : '') + ')';
  const linear = v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
  const gamma = v => 255 * (v <= .0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - .055);
  const within = (v, low = 0, high = 1) => Math.min(high, Math.max(low, v));
  function hsl([r, g, b]) {
    r /= 255; g /= 255; b /= 255;
    const top = Math.max(r, g, b), low = Math.min(r, g, b), d = top - low, l = (top + low) / 2;
    return [d ? (top === r ? ((g - b) / d + 6) % 6 : top === g ? (b - r) / d + 2 : (r - g) / d + 4) / 6 : 0, d ? d / (1 - Math.abs(2 * l - 1)) : 0, l];
  }
  function rgb(h, s, l) {
    const part = n => { const k = (n + h * 12) % 12; return 255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
    return [part(0), part(8), part(4)];
  }
  // node: what holds the color. look: { map, scheme } of the slide. own: what "phClr" stands for in the theme's styles.
  function colorIn(node, look, own) {
    for (const c of node?.children ?? []) {
      let out;
      const name = attr(c, 'val');
      switch (c.localName) {
        case 'srgbClr': out = hex(name); break;
        case 'sysClr': out = hex(attr(c, 'lastClr')) ?? (/text$/i.test(name) ? [0, 0, 0, 1] : [255, 255, 255, 1]); break;
        case 'schemeClr': out = name === 'phClr' ? own : look.scheme[look.map[name] ?? name]; break;
        case 'prstClr': {
          pen.fillStyle = '#000';
          pen.fillStyle = String(name).replace(/^dk/, 'dark').replace(/^lt/, 'light').replace(/^med/, 'medium');
          out = hex(pen.fillStyle.slice(1));
          break;
        }
        case 'scrgbClr': out = ['r', 'g', 'b'].map(k => gamma(within(share(c, k)))).concat(1); break;
        case 'hslClr': out = [...rgb(Number(attr(c, 'hue')) / 21_600_000 || 0, within(share(c, 'sat')), within(share(c, 'lum'))), 1]; break;
        default: continue;
      }
      if (!out) return null;
      out = [...out];
      for (const change of c.children) {
        const v = share(change, 'val'), set = (h, s, l) => out.splice(0, 3, ...rgb(h, within(s), within(l)));
        const [h, s, l] = hsl(out);
        switch (change.localName) {
          case 'lumMod': set(h, s, l * v); break;
          case 'lumOff': set(h, s, l + v); break;
          case 'satMod': set(h, s * v, l); break;
          case 'shade': for (let i = 0; i < 3; i++) out[i] = gamma(within(linear(out[i]) * v)); break;
          case 'tint': for (let i = 0; i < 3; i++) out[i] = gamma(within(1 - (1 - linear(out[i])) * v)); break;
          case 'alpha': out[3] = within(v); break;
          case 'alphaMod': out[3] = within(out[3] * v); break;
          case 'gray': out.splice(0, 3, ...Array(3).fill(out[0] * .3 + out[1] * .59 + out[2] * .11)); break;
          case 'inv': for (let i = 0; i < 3; i++) out[i] = 255 - out[i]; break;
        }
      }
      return out;
    }
    return null;
  }
  // The fill a node names: { none }, { color }, { stops, angle, round }, { picture } or null when it says nothing.
  const fillNames = ['noFill', 'solidFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill'];
  function fillIn(node, look, own) {
    const fill = fillNames.includes(node?.localName) ? node : [...node?.children ?? []].find(child => fillNames.includes(child.localName));
    switch (fill?.localName) {
      case 'noFill': return { none: true };
      case 'solidFill': { const c = colorIn(fill, look, own); return c && { color: c }; }
      case 'pattFill': { const c = colorIn(kid(fill, 'bgClr'), look, own) ?? colorIn(kid(fill, 'fgClr'), look, own); return c && { color: c }; }
      case 'gradFill': {
        const stops = kids(kid(fill, 'gsLst'), 'gs').map(s => ({ at: within(share(s, 'pos')), color: colorIn(s, look, own) })).filter(s => s.color).sort((a, b) => a.at - b.at).slice(0, 20);
        if (!stops.length) return null;
        return { stops, angle: Number(attr(kid(fill, 'lin'), 'ang') ?? 0) / 60_000 || 0, round: kid(fill, 'path') && (() => { const to = kid(kid(fill, 'path'), 'fillToRect'), mid = (a, b) => within((share(to, a) + 1 - share(to, b)) / 2); return [mid('l', 'r'), mid('t', 'b')]; })(), color: stops[0].color };
      }
      case 'blipFill': return { picture: fill, links: look.links };
      case 'grpFill': return look.groupFill ?? null;
    }
    return null;
  }

  // Outlines. Each shape is a list of { d, fill, line }: what to draw, and whether it is filled and outlined.
  function arc(rx, ry, from, sweep, x, y) { // on from (x, y); angles in degrees, as they are seen
    const bend = a => { const t = a * Math.PI / 180; return Math.atan2(rx * Math.sin(t), ry * Math.cos(t)); };
    sweep = within(sweep, -359.99, 359.99);
    const a = bend(from), cx = x - rx * Math.cos(a), cy = y - ry * Math.sin(a), at = angle => [cx + rx * Math.cos(bend(angle)), cy + ry * Math.sin(bend(angle))];
    const half = at(from + sweep / 2), end = at(from + sweep), way = sweep > 0 ? 1 : 0;
    return { d: [half, end].map(([ex, ey]) => `A${fine(rx)} ${fine(ry)} 0 0 ${way} ${fine(ex)} ${fine(ey)}`).join(''), end };
  }
  const poly = (...points) => 'M' + points.map(p => p.map(fine).join(' ')).join('L') + 'Z';
  // Presets, at a size, with their adjustments (shares of the shorter side, mostly).
  function preset(name, w, h, adjust) {
    const s = Math.min(w, h), a = (n, usual) => (adjust[n] ?? adjust[n + 1 + ''] ?? usual * 100_000) / 100_000, one = usual => (adjust.adj ?? adjust.adj1 ?? usual * 100_000) / 100_000;
    const corners = (tl, tr, br, bl) => `M${fine(tl)} 0H${fine(w - tr)}${tr ? `A${fine(tr)} ${fine(tr)} 0 0 1 ${fine(w)} ${fine(tr)}` : ''}V${fine(h - br)}${br ? `A${fine(br)} ${fine(br)} 0 0 1 ${fine(w - br)} ${fine(h)}` : ''}H${fine(bl)}${bl ? `A${fine(bl)} ${fine(bl)} 0 0 1 0 ${fine(h - bl)}` : ''}V${fine(tl)}${tl ? `A${fine(tl)} ${fine(tl)} 0 0 1 ${fine(tl)} 0` : ''}Z`;
    const oval = (x, y, rx, ry, way = 1) => `M${fine(x - rx)} ${fine(y)}A${fine(rx)} ${fine(ry)} 0 1 ${way} ${fine(x + rx)} ${fine(y)}A${fine(rx)} ${fine(ry)} 0 1 ${way} ${fine(x - rx)} ${fine(y)}Z`;
    const ring = (n, inner, turn = -90) => poly(...Array.from({ length: n }, (_, i) => { const t = (turn + i * 360 / n) * Math.PI / 180, r = i % 2 ? inner : 1; return [w / 2 + w / 2 * r * Math.cos(t), h / 2 + h / 2 * r * Math.sin(t)]; }));
    const whole = d => [{ d, fill: true, line: true }], open = d => [{ d, line: true }];
    const round = within(one(.16667), 0, .5) * s;
    // An arrow to the right in a box of (l, t): head length and shaft from its adjustments.
    const arrow = (l, t, both) => { const shaft = within(a('adj1', .5)) * t / 2, head = Math.min(a('adj2', .5) * Math.min(l, t), both ? l / 2 : l), m = t / 2;
      return [...(both ? [[0, m], [head, 0], [head, m - shaft]] : [[0, m - shaft]]), [l - head, m - shaft], [l - head, 0], [l, m], [l - head, t], [l - head, m + shaft], ...(both ? [[head, m + shaft], [head, t]] : [[0, m + shaft]])]; };
    const callout = body => { const x = w / 2 + a('adj1', -.20833) * w, y = h / 2 + a('adj2', .625) * h, wide = Math.abs(x - w / 2) / w > Math.abs(y - h / 2) / h;
      return body + (wide ? poly([x < w / 2 ? 1 : w - 1, h * .42], [x, y], [x < w / 2 ? 1 : w - 1, h * .58]) : poly([w * (x < w / 2 ? .17 : .58), y < h / 2 ? 1 : h - 1], [x, y], [w * (x < w / 2 ? .42 : .83), y < h / 2 ? 1 : h - 1])); };
    switch (name) {
      case 'line': case 'straightConnector1': return open(`M0 0L${fine(w)} ${fine(h)}`);
      case 'bentConnector2': return open(`M0 0H${fine(w)}V${fine(h)}`);
      case 'bentConnector3': case 'bentConnector4': case 'bentConnector5': return open(`M0 0H${fine(w * a('adj1', .5))}V${fine(h)}H${fine(w)}`);
      case 'curvedConnector2': return open(`M0 0Q${fine(w)} 0 ${fine(w)} ${fine(h)}`);
      case 'curvedConnector3': case 'curvedConnector4': case 'curvedConnector5': { const x = w * a('adj1', .5); return open(`M0 0Q${fine(x)} 0 ${fine(x)} ${fine(h / 2)}T${fine(w)} ${fine(h)}`); }
      case 'roundRect': case 'flowChartAlternateProcess': return whole(corners(round, round, round, round));
      case 'flowChartTerminator': return whole(corners(s / 2, s / 2, s / 2, s / 2));
      case 'round1Rect': return whole(corners(0, round, 0, 0));
      case 'round2SameRect': { const top = within(a('adj1', .16667), 0, .5) * s, low = within(a('adj2', 0), 0, .5) * s; return whole(corners(top, top, low, low)); }
      case 'round2DiagRect': { const x = within(a('adj1', .16667), 0, .5) * s, y = within(a('adj2', 0), 0, .5) * s; return whole(corners(x, y, x, y)); }
      case 'snip1Rect': return whole(poly([0, 0], [w - round, 0], [w, round], [w, h], [0, h]));
      case 'snip2SameRect': return whole(poly([round, 0], [w - round, 0], [w, round], [w, h], [0, h], [0, round]));
      case 'foldedCorner': { const x = within(one(.16667), 0, .5) * s; return whole(poly([0, 0], [w, 0], [w, h - x], [w - x, h], [0, h])); }
      case 'ellipse': case 'flowChartConnector': case 'cloud': return whole(oval(w / 2, h / 2, w / 2, h / 2));
      case 'donut': { const t = within(one(.25), 0, .5) * s; return whole(oval(w / 2, h / 2, w / 2, h / 2) + oval(w / 2, h / 2, w / 2 - t, h / 2 - t, 0)); }
      case 'frame': { const t = within(one(.125), 0, .5) * s; return whole(poly([0, 0], [w, 0], [w, h], [0, h]) + poly([t, t], [t, h - t], [w - t, h - t], [w - t, t])); }
      case 'bevel': { const t = within(one(.125), 0, .5) * s; return [...whole(poly([0, 0], [w, 0], [w, h], [0, h])), ...open(poly([t, t], [w - t, t], [w - t, h - t], [t, h - t]) + `M0 0L${fine(t)} ${fine(t)}M${fine(w)} 0L${fine(w - t)} ${fine(t)}M${fine(w)} ${fine(h)}L${fine(w - t)} ${fine(h - t)}M0 ${fine(h)}L${fine(t)} ${fine(h - t)}`)]; }
      case 'triangle': case 'flowChartExtract': return whole(poly([w * within(one(.5)), 0], [w, h], [0, h]));
      case 'flowChartMerge': return whole(poly([0, 0], [w, 0], [w / 2, h]));
      case 'rtTriangle': return whole(poly([0, 0], [w, h], [0, h]));
      case 'diamond': case 'flowChartDecision': return whole(poly([w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]));
      case 'parallelogram': { const x = Math.min(one(.25) * s, w); return whole(poly([x, 0], [w, 0], [w - x, h], [0, h])); }
      case 'flowChartInputOutput': return whole(poly([w / 5, 0], [w, 0], [w * .8, h], [0, h]));
      case 'trapezoid': { const x = Math.min(one(.25) * s, w / 2); return whole(poly([x, 0], [w - x, 0], [w, h], [0, h])); }
      case 'pentagon': return whole(poly([w / 2, 0], [w, h * .382], [w * .809, h], [w * .191, h], [0, h * .382]));
      case 'hexagon': case 'flowChartPreparation': { const x = Math.min(one(.25) * s, w / 2); return whole(poly([x, 0], [w - x, 0], [w, h / 2], [w - x, h], [x, h], [0, h / 2])); }
      case 'octagon': { const x = within(one(.29289), 0, .5) * s; return whole(poly([x, 0], [w - x, 0], [w, x], [w, h - x], [w - x, h], [x, h], [0, h - x], [0, x])); }
      case 'homePlate': { const x = Math.min(one(.5) * s, w); return whole(poly([0, 0], [w - x, 0], [w, h / 2], [w - x, h], [0, h])); }
      case 'chevron': { const x = Math.min(one(.5) * s, w); return whole(poly([0, 0], [w - x, 0], [w, h / 2], [w - x, h], [0, h], [x, h / 2])); }
      case 'rightArrow': case 'notchedRightArrow': case 'stripedRightArrow': return whole(poly(...arrow(w, h)));
      case 'leftArrow': return whole(poly(...arrow(w, h).map(([x, y]) => [w - x, y])));
      case 'downArrow': return whole(poly(...arrow(h, w).map(([x, y]) => [y, x])));
      case 'bentUpArrow': { const t = a('adj1', .25) * s, half = a('adj2', .25) * s, head = a('adj3', .25) * s, x = w - half; return whole(poly([0, h - t], [x - t / 2, h - t], [x - t / 2, head], [x - half, head], [x, 0], [w, head], [x + t / 2, head], [x + t / 2, h], [0, h])); }
      case 'upArrow': return whole(poly(...arrow(h, w).map(([x, y]) => [y, h - x])));
      case 'leftRightArrow': return whole(poly(...arrow(w, h, true)));
      case 'upDownArrow': return whole(poly(...arrow(h, w, true).map(([x, y]) => [y, x])));
      case 'plus': case 'mathPlus': { const x = within(one(.25), 0, .5) * s; return whole(poly([x, 0], [w - x, 0], [w - x, x], [w, x], [w, h - x], [w - x, h - x], [w - x, h], [x, h], [x, h - x], [0, h - x], [0, x], [x, x])); }
      case 'star4': return whole(ring(8, .25)); case 'star5': return whole(ring(10, .382)); case 'star6': return whole(ring(12, .577)); case 'star8': return whole(ring(16, .75));
      case 'can': case 'flowChartMagneticDisk': { const y = Math.min(one(.25) * s, h) / 2; return [...whole(`M0 ${fine(y)}A${fine(w / 2)} ${fine(y)} 0 0 1 ${fine(w)} ${fine(y)}V${fine(h - y)}A${fine(w / 2)} ${fine(y)} 0 0 1 0 ${fine(h - y)}Z`), ...open(`M0 ${fine(y)}A${fine(w / 2)} ${fine(y)} 0 0 0 ${fine(w)} ${fine(y)}`)]; }
      case 'cube': { const x = within(one(.25)) * s; return [...whole(poly([x, 0], [w, 0], [w, h - x], [w - x, h], [0, h], [0, x])), ...open(`M0 ${fine(x)}H${fine(w - x)}V${fine(h)}M${fine(w - x)} ${fine(x)}L${fine(w)} 0`)]; }
      case 'flowChartDocument': return whole(`M0 0H${fine(w)}V${fine(h * .8)}C${fine(w / 2)} ${fine(h * .8)} ${fine(w / 2)} ${fine(h * 1.1)} 0 ${fine(h * .93)}Z`);
      case 'flowChartPredefinedProcess': return [...whole(poly([0, 0], [w, 0], [w, h], [0, h])), ...open(`M${fine(w / 8)} 0V${fine(h)}M${fine(w * 7 / 8)} 0V${fine(h)}`)];
      case 'arc': case 'pie': case 'chord': case 'blockArc': {
        const usual = { arc: [270, 0], pie: [0, 270], chord: [45, 270], blockArc: [180, 0] }[name], from = (adjust.adj1 ?? usual[0] * 60_000) / 60_000, to = (adjust.adj2 ?? usual[1] * 60_000) / 60_000;
        const sweep = ((to - from) % 360 + 360) % 360 || 360, rx = w / 2, ry = h / 2;
        const spot = (deg, x = rx, y = ry) => { const t = deg * Math.PI / 180, b = Math.atan2(x * Math.sin(t), y * Math.cos(t)); return [rx + x * Math.cos(b), ry + y * Math.sin(b)]; };
        const start = spot(from), curve = 'M' + start.map(fine).join(' ') + arc(rx, ry, from, sweep, ...start).d;
        if (name === 'arc') return open(curve);
        if (name === 'chord') return whole(curve + 'Z');
        if (name === 'pie') return whole(curve + `L${fine(rx)} ${fine(ry)}Z`);
        const t = within((adjust.adj3 ?? 25_000) / 100_000, 0, .5) * s, back = spot(to, rx - t, ry - t);
        return whole(curve + 'L' + back.map(fine).join(' ') + arc(Math.max(rx - t, .1), Math.max(ry - t, .1), to, -sweep, ...back).d + 'Z');
      }
      case 'leftBracket': case 'rightBracket': { const y = Math.min(within(one(.08333), 0, .5) * s, h / 2), [x0, x1, way] = name === 'leftBracket' ? [w, 0, 0] : [0, w, 1]; return open(`M${fine(x0)} 0A${fine(w)} ${fine(y)} 0 0 ${way} ${fine(x1)} ${fine(y)}V${fine(h - y)}A${fine(w)} ${fine(y)} 0 0 ${way} ${fine(x0)} ${fine(h)}`); }
      case 'leftBrace': case 'rightBrace': { const m = h * within(a('adj2', .5)), y = Math.min(a('adj1', .08333) * s, m, (h - m)), x = n => fine(name === 'leftBrace' ? w - n : n), c = w / 2; return open(`M${x(0)} 0Q${x(c)} 0 ${x(c)} ${fine(y)}V${fine(m - y)}Q${x(c)} ${fine(m)} ${x(w)} ${fine(m)}Q${x(c)} ${fine(m)} ${x(c)} ${fine(m + y)}V${fine(h - y)}Q${x(c)} ${fine(h)} ${x(0)} ${fine(h)}`); }
      case 'wedgeRectCallout': return whole(callout(poly([0, 0], [w, 0], [w, h], [0, h])));
      case 'wedgeRoundRectCallout': return whole(callout(corners(...Array(4).fill(s * .16667))));
      case 'wedgeEllipseCallout': case 'cloudCallout': return whole(callout(oval(w / 2, h / 2, w / 2, h / 2)));
      default: return whole(poly([0, 0], [w, 0], [w, h], [0, h]));
    }
  }
  // How far a shape's text stays from its sides: left, top, right, bottom.
  function textRoom(name, w, h, adjust) {
    const s = Math.min(w, h), one = (usual, n = 'adj') => (adjust[n] ?? usual * 100_000) / 100_000, shaft = l => l * (1 - within(one(.5, 'adj1'))) / 2;
    switch (name) {
      case 'ellipse': case 'flowChartConnector': case 'donut': case 'wedgeEllipseCallout': return [w * .1464, h * .1464, w * .1464, h * .1464];
      case 'roundRect': case 'flowChartAlternateProcess': { const x = within(one(.16667), 0, .5) * s * .29289; return [x, x, x, x]; }
      case 'diamond': case 'flowChartDecision': return [w / 4, h / 4, w / 4, h / 4];
      case 'triangle': return [w / 4, h / 2, w / 4, 0];
      case 'rightArrow': case 'leftArrow': case 'leftRightArrow': return [0, shaft(h), 0, shaft(h)];
      case 'upArrow': case 'downArrow': case 'upDownArrow': return [shaft(w), 0, shaft(w), 0];
      case 'homePlate': return [0, 0, Math.min(one(.5) * s, w) / 2, 0];
      case 'chevron': { const x = Math.min(one(.5) * s, w / 2); return [x, 0, x, 0]; }
      case 'parallelogram': case 'trapezoid': case 'hexagon': { const x = Math.min(one(.25) * s, w / 2) / 2; return [x, 0, x, 0]; }
      case 'can': case 'flowChartMagneticDisk': return [0, Math.min(one(.25) * s, h), 0, 0];
      case 'bevel': case 'frame': { const x = within(one(.125), 0, .5) * s; return [x, x, x, x]; }
      default: return null;
    }
  }
  const adjustments = geometry => Object.fromEntries(kids(kid(geometry, 'avLst'), 'gd').slice(0, 20).map(g => [attr(g, 'name'), Number(/^val (-?\d+)$/.exec(attr(g, 'fmla') ?? '')?.[1])]).filter(([, v]) => Number.isFinite(v)));
  // A shape's own outline: its guides are small formulas, worked out in order.
  function custom(geometry, w, h) {
    const W = w * 9525, H = h * 9525, s = Math.min(W, H), turn = 21_600_000, rad = v => v / turn * 2 * Math.PI;
    const known = { w: W, h: H, l: 0, t: 0, r: W, b: H, hc: W / 2, vc: H / 2, ss: s, ls: Math.max(W, H), cd2: turn / 2, cd4: turn / 4, cd8: turn / 8, '3cd4': turn * .75, '3cd8': turn * .375, '5cd8': turn * .625, '7cd8': turn * .875 };
    const guides = new Map(Object.entries(known));
    const value = name => { const n = Number(name); if (Number.isFinite(n)) return n; const part = /^(w|h|ss)d(\d+)$/.exec(name ?? ''); return guides.get(name) ?? (part ? known[part[1]] / part[2] : 0); };
    for (const guide of [...kids(kid(geometry, 'avLst'), 'gd'), ...kids(kid(geometry, 'gdLst'), 'gd')].slice(0, 2000)) {
      const [op, ...rest] = (attr(guide, 'fmla') ?? '').trim().split(/\s+/), [x = 0, y = 0, z = 0] = rest.map(value);
      const out = { val: () => x, '*/': () => x * y / z, '+-': () => x + y - z, '+/': () => (x + y) / z, '?:': () => x > 0 ? y : z, abs: () => Math.abs(x), max: () => Math.max(x, y), min: () => Math.min(x, y), pin: () => within(y, x, z),
        sqrt: () => Math.sqrt(x), mod: () => Math.hypot(x, y, z), sin: () => x * Math.sin(rad(y)), cos: () => x * Math.cos(rad(y)), tan: () => x * Math.tan(rad(y)), at2: () => Math.atan2(y, x) / 2 / Math.PI * turn,
        cat2: () => x * Math.cos(Math.atan2(z, y)), sat2: () => x * Math.sin(Math.atan2(z, y)) }[op]?.();
      guides.set(attr(guide, 'name'), Number.isFinite(out) ? out : 0);
    }
    return kids(kid(geometry, 'pathLst'), 'path').slice(0, 200).map(path => {
      const sx = Number(attr(path, 'w')) > 0 ? w / attr(path, 'w') : 1 / 9525, sy = Number(attr(path, 'h')) > 0 ? h / attr(path, 'h') : 1 / 9525;
      const d = [];
      let at = [0, 0];
      for (const step of path.children) {
        if (d.length > 20_000) break;
        const points = kids(step, 'pt').map(p => [value(attr(p, 'x')) * sx, value(attr(p, 'y')) * sy]);
        const mark = { moveTo: 'M', lnTo: 'L', cubicBezTo: 'C', quadBezTo: 'Q' }[step.localName];
        if (mark && points.length) { d.push(mark + points.map(p => p.map(fine).join(' ')).join(' ')); at = points.at(-1); }
        else if (step.localName === 'arcTo') { const part = arc(Math.abs(value(attr(step, 'wR')) * sx), Math.abs(value(attr(step, 'hR')) * sy), value(attr(step, 'stAng')) / 60_000, value(attr(step, 'swAng')) / 60_000, ...at); d.push(part.d); at = part.end; }
        else if (step.localName === 'close') d.push('Z');
      }
      return { d: d.join(''), fill: attr(path, 'fill') !== 'none', line: flag(path, 'stroke') !== false };
    }).filter(path => path.d);
  }

  // Text styles: what a paragraph's or a run's properties say, on top of what they build on.
  const typefaces = { calibri: 'Carlito', cambria: 'Caladea', arial: 'Liberation Sans', helvetica: 'Liberation Sans', 'times new roman': 'Liberation Serif', 'courier new': 'Liberation Mono' };
  const fontName = name => name.replace(/[^\p{L}\p{M}\p{N} ._&'+-]/gu, '').slice(0, 80);
  function fontFamily(name, look) {
    if (name?.startsWith('+')) name = look.fonts[name.slice(1, 3)];
    if (!name) return null;
    const bare = fontName(name), low = bare.toLowerCase();
    const kind = /mono|courier|consol|code|menlo/.test(low) ? 'monospace' : /times|georgia|garamond|cambria|serif|roman|palatino|slab|book|baskerville|playfair|merriweather/.test(low) && !/sans/.test(low) ? 'serif' : 'sans-serif';
    return [bare, typefaces[low]].filter(Boolean).map(n => '"' + n + '"').join(', ') + ', ' + kind;
  }
  function runLook(props, look) {
    if (!props) return {};
    const out = {}, size = Number(attr(props, 'sz')), under = attr(props, 'u'), struck = attr(props, 'strike'), caps = attr(props, 'cap'), raised = share(props, 'baseline', null), apart = Number(attr(props, 'spc'));
    if (size > 0) out.size = Math.min(size / 75, 1000);
    for (const key of ['b', 'i']) { const on = flag(props, key); if (on !== undefined) out[key] = on; }
    if (under) out.u = under !== 'none';
    if (struck) out.strike = struck !== 'noStrike';
    if (caps) out.caps = caps;
    if (raised !== null) out.raised = raised;
    if (apart) out.apart = apart / 75;
    const ink = fillIn(props, look); if (ink?.color) out.color = ink.color;
    const font = fontFamily(attr(kid(props, 'latin'), 'typeface'), look); if (font) out.font = font;
    const back = colorIn(kid(props, 'highlight'), look); if (back) out.back = back;
    return out;
  }
  const spacing = node => { const part = kid(node, 'spcPct'), points = kid(node, 'spcPts'); return part ? { part: within(share(part, 'val', 1), 0, 10) } : points ? { px: Number(attr(points, 'val')) / 75 || 0 } : null; };
  function lines(props, look) {
    if (!props) return {};
    const out = {}, align = { l: 'left', ctr: 'center', r: 'right', just: 'justify', dist: 'justify' }[attr(props, 'algn')];
    if (align) out.align = align;
    for (const [key, name] of [['margin', 'marL'], ['indent', 'indent']]) if (attr(props, name) != null) out[key] = px(attr(props, name));
    for (const [key, name] of [['height', 'lnSpc'], ['before', 'spcBef'], ['after', 'spcAft']]) { const space = spacing(kid(props, name)); if (space) out[key] = space; }
    if (flag(props, 'rtl') !== undefined) out.rtl = flag(props, 'rtl');
    for (const child of props.children) {
      switch (child.localName) {
        case 'buNone': out.bullet = null; break;
        case 'buChar': out.bullet = { char: attr(child, 'char') ?? '•' }; break;
        case 'buAutoNum': out.bullet = { number: attr(child, 'type') ?? 'arabicPeriod', from: Number(attr(child, 'startAt')) || 1 }; break;
        case 'buBlip': out.bullet = { char: '•' }; break;
        case 'buFont': out.bulletFont = attr(child, 'typeface') ?? ''; break;
        case 'buClr': out.bulletColor = colorIn(child, look); break;
        case 'buClrTx': out.bulletColor = null; break;
        case 'buSzPct': out.bulletSize = within(share(child, 'val', 1), .25, 4); break;
      }
    }
    const run = runLook(kid(props, 'defRPr'), look);
    if (Object.keys(run).length) out.run = run;
    return out;
  }
  const over = (base, more) => ({ ...base, ...more, run: { ...base?.run, ...more?.run } });
  const pictureFonts = { '§': '▪', 'Ø': '➢', 'ü': '✓', 'q': '❑', 'v': '❖', 'l': '●', 'n': '■', 'à': '→', 'è': '➔', 'ð': '⇨', 'J': '☺', 'u': '◆', 'w': '◆', 'o': '□', '¡': '○', '¨': '▫' };
  const bulletText = (char, font) => /wingdings|webdings/i.test(font ?? '') ? pictureFonts[char] ?? '•' : /symbol/i.test(font ?? '') || /[\uf000-\uf0ff]/.test(char) ? pictureFonts[String.fromCharCode(char.charCodeAt(0) - 0xf000)] ?? '•' : char.slice(0, 4);
  function numberText(type, n) {
    const form = /^alphaLc/.test(type) ? letters(n) : /^alphaUc/.test(type) ? letters(n).toUpperCase() : /^romanLc/.test(type) ? roman(n) : /^romanUc/.test(type) ? roman(n).toUpperCase() : String(n);
    return /ParenBoth$/.test(type) ? '(' + form + ')' : /ParenR$/.test(type) ? form + ')' : /Plain$/.test(type) ? form : form + '.';
  }
  // Text typed in the Symbol font: Latin letters that stand for Greek ones.
  const greek = Object.fromEntries([...'ABCDEFGHIKLMNOPQRSTUWXYZabcdefghiklmnopqrstuwxyz'].map((c, i) => [c, [...'ΑΒΧΔΕΦΓΗΙΚΛΜΝΟΠΘΡΣΤΥΩΞΨΖαβχδεφγηικλμνοπθρστυωξψζ'][i]]));
  const fromSymbol = text => text.replace(/[\uf020-\uf0ff]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xf000)).replace(/[A-Za-z]/g, c => greek[c] ?? c).replace(/[£³¹®Þ¥´·Îå]/g, c => ({ '£': '≤', '³': '≥', '¹': '≠', '®': '→', 'Þ': '⇒', '¥': '∞', '´': '×', '·': '•', 'Î': '∈', 'å': '∑' })[c]);
  // A formula in one line of text: a fraction as a/b, a power as x^2.
  function formula(node, deep = 0) {
    if (!node || deep > 30) return '';
    const all = n => [...n?.children ?? []].map(child => formula(child, deep + 1)).join(''), part = name => all(kid(node, name)), group = text => /^[^\s+\-−=*/·]*$/.test(text) || /^\([^()]*\)$/.test(text) ? text : '(' + text + ')';
    const props = kid(node, node.localName + 'Pr');
    switch (node.localName) {
      case 't': return node.textContent;
      case 'f': return attr(kid(props, 'type'), 'val') === 'noBar' ? part('num') + ' ' + part('den') : group(part('num')) + '/' + group(part('den'));
      case 'sSup': return part('e') + '^' + group(part('sup'));
      case 'sSub': return part('e') + '_' + group(part('sub'));
      case 'sSubSup': return part('e') + '_' + group(part('sub')) + '^' + group(part('sup'));
      case 'func': return part('fName') + ' ' + part('e');
      case 'rad': return (part('deg') ? group(part('deg')) : '') + '√' + group(part('e'));
      case 'nary': return (val(props, 'chr') ?? '∫') + (part('sub') ? '_' + group(part('sub')) : '') + (part('sup') ? '^' + group(part('sup')) : '') + ' ' + part('e');
      case 'd': return (val(props, 'begChr') ?? '(') + kids(node, 'e').map(all).join(val(props, 'sepChr') ?? '|') + (val(props, 'endChr') ?? ')');
      case 'm': if (kid(node, 'mr')) return kids(node, 'mr').map(row => kids(row, 'e').map(all).join(' ')).join('; '); return all(node);
      case 'rPr': case 'ctrlPr': return '';
      default: return all(node);
    }
  }
  // Whether this device has a font: text in it is then as wide as it was meant to be.
  const fontsHere = new Map();
  function hasFont(family) {
    const name = family.split(',')[0];
    if (!fontsHere.has(family)) {
      const wide = f => { pen.font = '40px ' + f; return pen.measureText('mmMWwwlli10%').width; };
      const there = one => wide(one + ', monospace') !== wide('monospace') || wide(one + ', serif') !== wide('serif');
      fontsHere.set(family, there(name) || (family.split(',').length > 2 && there(family.split(',')[1])));
    }
    return fontsHere.get(family);
  }

  // The looks of the table styles PowerPoint has built in, which files name but don't describe.
  const tableAccents = { '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}': 'accent1', '{21E4AEA4-8DFA-4A89-87EB-49C32662AFE0}': 'accent2', '{F5AB1C69-6EDB-4FF4-983F-18BD219EF322}': 'accent3', '{00A15C55-8517-42AA-B614-E9B94910E393}': 'accent4',
    '{7DF18680-E054-41AD-8BC1-D1AEF772440D}': 'accent5', '{93296810-A885-4BE3-A3E7-6D5BEEA58F35}': 'accent6', '{073A0DAA-6AF3-43AB-8588-CEC1D06C72B9}': 'dk1' };
  const tableGrid = '{5940675A-B579-460E-94D1-54222C63F5DA}';

  async function slides(bytes) {
    const zip = openZip(bytes), part = await mainPart(zip, 'officeDocument', 'ppt/presentation.xml');
    const deck = await zip.xml(part);
    if (!deck) throw damaged();
    const deckLinks = await zip.links(part), size = kid(deck, 'sldSz');
    const width = within(px(attr(size, 'cx') ?? 9_144_000), 50, 6000), height = within(px(attr(size, 'cy') ?? 6_858_000), 50, 6000);
    const all = kids(kid(deck, 'sldIdLst'), 'sldId').map(id => deckLinks[id.getAttribute('r:id') ?? [...id.attributes].find(a => a.localName === 'id' && a.namespaceURI)?.value]).filter(link => link && !link.external);
    const shown = all.slice(0, LIMITS.pages);
    const tableSheet = Object.values(deckLinks).find(l => l.type === 'tableStyles' && !l.external);
    const tableStyles = new Map(kids(tableSheet && await zip.xml(tableSheet.target).catch(() => null), 'tblStyle').map(s => [attr(s, 'styleId'), s]));

    // Fonts in the file, when they are stored as they are (Canva does; PowerPoint and Google Slides pack them in a way of
    // their own). The browser checks a font before it uses it.
    let fontRoom = 20e6;
    for (const entry of kids(kid(deck, 'embeddedFontLst'), 'embeddedFont').slice(0, 40)) {
      const name = attr(kid(entry, 'font'), 'typeface');
      for (const [kind, weight, style] of [['regular', '400', 'normal'], ['bold', '700', 'normal'], ['italic', '400', 'italic'], ['boldItalic', '700', 'italic']]) {
        const link = deckLinks[attr(kid(entry, kind), 'id')], data = name && link && !link.external && fontRoom > 0 && await zip.read(link.target).catch(() => null);
        if (!data || data.length < 100) continue;
        fontRoom -= data.length;
        const head = new DataView(data.buffer, data.byteOffset), length = head.getUint32(4, true);
        if (head.getUint32(12, true) & 0x10000004 || length > data.length - 20) continue;
        await new FontFace(fontName(name), data.slice(data.length - length), { weight, style }).load().then(face => document.fonts.add(face), () => {});
      }
    }

    let nodes = 0, ids = 0;
    const room = () => { if (++nodes > LIMITS.nodes) throw tooBig(); };
    const parts = new Map(); // what several slides share is read once
    const shared = (name, read) => { if (!parts.has(name)) parts.set(name, read()); return parts.get(name); };
    const linkOf = (links, type) => Object.values(links).find(l => l.type === type && !l.external)?.target;
    const colorMap = node => Object.fromEntries([...node?.attributes ?? []].map(a => [a.localName, a.value]));
    // The shapes of a master or layout that slides build on, by what they are for.
    const holders = root => [...root?.getElementsByTagNameNS('*', 'sp') ?? [], ...root?.getElementsByTagNameNS('*', 'pic') ?? []].map(node => ({ node, ph: find(node, 'ph') })).filter(h => h.ph)
      .map(({ node, ph }) => ({ node, type: attr(ph, 'type') ?? 'obj', idx: attr(ph, 'idx') }));
    const master = name => shared(name, async () => {
      const root = await zip.xml(name), links = await zip.links(name), themePart = linkOf(links, 'theme'), theme = kid(themePart && await zip.xml(themePart), 'themeElements');
      const scheme = {};
      for (const c of kid(theme, 'clrScheme')?.children ?? []) scheme[c.localName] = colorIn(c, { scheme: {}, map: {} });
      const fonts = kid(theme, 'fontScheme'), face = kind => attr(kid(kid(fonts, kind), 'latin'), 'typeface');
      return { root, links, map: colorMap(kid(root, 'clrMap')), scheme, fonts: { mj: face('majorFont'), mn: face('minorFont') }, formats: kid(theme, 'fmtScheme'), holders: holders(root) };
    });
    const layout = name => shared(name, async () => {
      const root = await zip.xml(name), links = await zip.links(name), from = linkOf(links, 'slideMaster');
      return { root, links, holders: holders(root), master: from ? await master(from) : null };
    });
    const pictures = new Map();
    const picture = target => {
      if (!pictures.has(target)) pictures.set(target, (async () => {
        const ending = target.split('.').pop().toLowerCase(), type = ending === 'emf' ? 'image/bmp' : imageTypes[ending];
        let data = type && await zip.read(target, LIMITS.image).catch(() => null);
        if (data && ending === 'emf') data = drawnPicture(data);
        return data ? URL.createObjectURL(new Blob([data], { type })) : null;
      })());
      return pictures.get(target);
    };

    // ---- One slide
    async function slide(name) {
      const root = await zip.xml(name);
      if (!root) throw damaged();
      const links = await zip.links(name), under = linkOf(links, 'slideLayout'), plan = under ? await layout(under) : null, base = plan?.master;
      const mapOf = node => { const own = kid(kid(node, 'clrMapOvr'), 'overrideClrMapping'); return own ? colorMap(own) : null; };
      const look = { scheme: base?.scheme ?? {}, fonts: base?.fonts ?? {}, links, map: mapOf(root) ?? mapOf(plan?.root) ?? base?.map ?? { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' } };
      const formats = (list, index) => kid(base?.formats, list)?.children[index];
      // A style's reference into the theme: { node, own } with the color it gives there.
      const refer = (style, name) => {
        const ref = kid(style, name), index = Number(attr(ref, 'idx'));
        if (!ref || !index) return null;
        const own = colorIn(ref, look);
        return { own, node: name === 'lnRef' ? formats('lnStyleLst', index - 1) : index > 1000 ? formats('bgFillStyleLst', index - 1001) : formats('fillStyleLst', index - 1) };
      };
      const presetText = kid(deck, 'defaultTextStyle'), styles = kid(base?.root, 'txStyles');
      const level = (list, n) => lines(kid(list, 'lvl' + (n + 1) + 'pPr'), look);

      // Fills and outlines, in the shape's own drawing.
      async function paintOf(fill, w, h, defs) {
        if (!fill || fill.none) return 'none';
        if (fill.stops?.length > 1) {
          const id = 'g' + ++ids, stops = fill.stops.map(s => draw('stop', { offset: s.at, 'stop-color': css([...s.color.slice(0, 3), 1]), 'stop-opacity': fine(s.color[3]) }));
          const t = fill.angle * Math.PI / 180, x = Math.cos(t) / 2, y = Math.sin(t) / 2, reach = Math.abs(Math.cos(t)) + Math.abs(Math.sin(t));
          defs.append(fill.round ? draw('radialGradient', { id, cx: fill.round[0], cy: fill.round[1], r: fine(Math.hypot(Math.max(fill.round[0], 1 - fill.round[0]), Math.max(fill.round[1], 1 - fill.round[1]))) }, ...stops) : draw('linearGradient', { id, x1: fine(.5 - x * reach), y1: fine(.5 - y * reach), x2: fine(.5 + x * reach), y2: fine(.5 + y * reach) }, ...stops));
          return 'url(#' + id + ')';
        }
        return css(fill.color) ?? 'none';
      }
      async function imageOf({ picture: node, links: from }, w, h) {
        const blip = kid(node, 'blip'), link = from[attr(blip, 'embed')] ?? from[attr(blip, 'link')];
        if (!link) return null;
        const url = !link.external && await picture(link.target);
        if (!url) return { missing: link.external ? 'Linked image, not loaded' : 'Image' };
        const crop = kid(node, 'srcRect'), place = kid(kid(node, 'stretch'), 'fillRect'), side = (n, k) => within(share(n, k), -10, .99);
        const [x, y] = [side(place, 'l') * w, side(place, 't') * h], bw = w - x - side(place, 'r') * w, bh = h - y - side(place, 'b') * h;
        const cw = Math.max(1 - side(crop, 'l') - side(crop, 'r'), .01), ch = Math.max(1 - side(crop, 't') - side(crop, 'b'), .01);
        const faded = share(kid(blip, 'alphaModFix'), 'amt', 1);
        return { node: draw('image', { href: url, x: fine(x - side(crop, 'l') / cw * bw), y: fine(y - side(crop, 't') / ch * bh), width: fine(Math.max(bw / cw, 0)), height: fine(Math.max(bh / ch, 0)), preserveAspectRatio: 'none', opacity: faded < 1 ? within(faded) : null }) };
      }
      // An outline's color, width, dashes and ends; props over what the theme's style says.
      function strokeOf(props, style) {
        const own = kid(props, 'ln'), ref = refer(style, 'lnRef');
        const fill = fillIn(own, look) ?? (ref && fillIn(ref.node, look, ref.own));
        if (!fill?.color || fill.none) return null;
        const wide = Math.max(px(attr(own, 'w') ?? attr(ref?.node, 'w') ?? 9525), .75), dash = val(own, 'prstDash') ?? val(ref?.node, 'prstDash');
        const dashes = { dot: [1, 3], sysDot: [1, 1], dash: [4, 3], sysDash: [3, 1], lgDash: [8, 3], dashDot: [4, 3, 1, 3], sysDashDot: [3, 1, 1, 1], lgDashDot: [8, 3, 1, 3], lgDashDotDot: [8, 3, 1, 3, 1, 3], sysDashDotDot: [3, 1, 1, 1, 1, 1] }[dash];
        const end = n => { const type = attr(kid(own, n), 'type'); return type && type !== 'none' ? type : null; };
        return { stroke: css(fill.color), 'stroke-width': fine(wide), 'stroke-dasharray': dashes?.map(d => fine(d * wide)).join(' '), 'stroke-linejoin': 'round', ends: [end('headEnd'), end('tailEnd')] };
      }
      function endMark(type, stroke, defs) {
        const id = 'e' + ++ids, shape = type === 'oval' ? draw('circle', { cx: 5, cy: 5, r: 4 }) : type === 'diamond' ? draw('path', { d: 'M5 0L10 5L5 10L0 5Z' }) : type === 'arrow' ? draw('path', { d: 'M1 1L9 5L1 9', fill: 'none', stroke: stroke.stroke, 'stroke-width': 1.8 }) : draw('path', { d: 'M0 0L10 5L0 10Z' });
        const w = type === 'arrow' ? 5 : 4;
        defs.append(draw('marker', { id, viewBox: '0 0 10 10', refX: type === 'oval' || type === 'diamond' ? 5 : 9, refY: 5, markerWidth: w, markerHeight: w, orient: 'auto-start-reverse', fill: stroke.stroke }, shape));
        return 'url(#' + id + ')';
      }

      // Where a shape is, from its xfrm, in the space of what it is in.
      const spotOf = xfrm => { const off = kid(xfrm, 'off'), ext = kid(xfrm, 'ext'); return off && ext ? { x: px(attr(off, 'x')), y: px(attr(off, 'y')), w: Math.max(px(attr(ext, 'cx')), 0), h: Math.max(px(attr(ext, 'cy')), 0), turn: Number(attr(xfrm, 'rot') ?? 0) / 60_000 || 0, flipH: !!flag(xfrm, 'flipH'), flipV: !!flag(xfrm, 'flipV') } : null; };
      function inside(spot, space) {
        if (!space) return spot;
        const out = { ...spot, x: (spot.x - space.x) * space.sx, y: (spot.y - space.y) * space.sy, w: spot.w * space.sx, h: spot.h * space.sy };
        if (space.flipH) { out.x = space.w - out.x - out.w; out.flipH = !out.flipH; out.turn = -out.turn; }
        if (space.flipV) { out.y = space.h - out.y - out.h; out.flipV = !out.flipV; out.turn = -out.turn; }
        return out;
      }
      function boxAt({ x, y, w, h, turn }) {
        const box = el('div', 'shape');
        Object.assign(box.style, { left: fine(x) + 'px', top: fine(y) + 'px', width: fine(w) + 'px', height: fine(h) + 'px' });
        if (turn) box.style.transform = 'rotate(' + fine(turn) + 'deg)';
        return box;
      }

      // Everything a shape's text builds on, by level: the master's styles, then its placeholders there and in the layout.
      function textBase(holder, chain, ink) {
        const kind = holder && (['title', 'ctrTitle'].includes(holder.type) ? 'titleStyle' : ['dt', 'ftr', 'sldNum'].includes(holder.type) ? 'otherStyle' : 'bodyStyle');
        const lists = [kind ? kid(styles, kind) : presetText, ...chain.map(node => kid(kid(node, 'txBody'), 'lstStyle'))];
        return n => lists.reduce((base, list, i) => { const out = over(base, level(list, n)); if (!i && ink && !holder) out.run.color = ink; return out; }, {});
      }
      // text: { body, base(level), color, scale }. Gives the filled box, or null when there is nothing in it.
      function textOf(body, { base, ink, props = [], w, h, plain }) {
        const paragraphs = kids(body, 'p');
        if (!paragraphs.length || !paragraphs.some(p => p.getElementsByTagNameNS('*', 't')[0]?.textContent || find(p, 'fld') || find(p, 'oMath'))) return null;
        const setting = name => { for (const node of props) { const v = attr(node, name); if (v != null) return v; } return null; };
        const fit = props.map(node => ['normAutofit', 'spAutoFit', 'noAutofit'].map(n => kid(node, n)).find(Boolean)).find(Boolean), scale = fit?.localName === 'normAutofit' ? within(share(fit, 'fontScale', 1), .1, 1) : 1, less = fit?.localName === 'normAutofit' ? within(share(fit, 'lnSpcReduction', 0), 0, .8) : 0;
        const box = el('div', plain ? 'text plain' : 'text'), inner = el('div'), counts = [], families = new Set();
        const side = (name, usual) => fine(px(setting(name) ?? usual));
        if (!plain) box.style.padding = [side('tIns', 45_720), side('rIns', 91_440), side('bIns', 45_720), side('lIns', 91_440)].map(n => n + 'px').join(' ');
        const anchor = setting('anchor');
        if (anchor === 'ctr') box.style.justifyContent = 'center'; else if (anchor === 'b') box.style.justifyContent = 'flex-end';
        if (setting('anchorCtr') === '1') box.style.alignItems = 'center';
        if (setting('wrap') === 'none') { box.classList.add('unwrapped'); }
        const upright = setting('vert');
        if (['vert', 'eaVert', 'wordArtVert'].includes(upright)) box.style.writingMode = 'vertical-rl'; else if (upright === 'vert270') box.style.writingMode = 'sideways-lr';
        const columns = within(Number(setting('numCol')) || 1, 1, 16);
        if (columns > 1) { inner.style.columnCount = columns; inner.style.columnGap = side('spcCol', 0) + 'px'; }
        const length = n => 'calc(var(--fit, 1) * ' + fine(n * scale) + 'px)';
        for (const [index, p] of paragraphs.entries()) {
          room();
          const own = kid(p, 'pPr'), depth = within(Number(attr(own, 'lvl')) || 0, 0, 8), look0 = over(base(depth), lines(own, look));
          const line = el('div', 'line'), usual = { size: 24, ...look0.run, ...(ink && !look0.run.color ? { color: ink } : {}) };
          let most = 0, said = false;
          const add = (text, style, props) => {
            if (!text) return;
            room();
            if (/^"Symbol"/.test(style.font ?? '')) { text = fromSymbol(text); style = { ...style, font: null }; }
            const span = el('span', '', text), c = span.style, link = links[attr(kid(props, 'hlinkClick'), 'id')], raised = style.raised;
            const at = style.size * (raised ? .66 : 1);
            most = Math.max(most, style.size);
            c.fontSize = length(at);
            if (style.b) c.fontWeight = '700';
            if (style.i) c.fontStyle = 'italic';
            if (link) { style = { ...style, u: true, color: look.scheme[look.map.hlink ?? 'hlink'] ?? style.color }; if (link.external) span.title = link.target.slice(0, 500); }
            if (style.u || style.strike) c.textDecoration = [style.u && 'underline', style.strike && 'line-through'].filter(Boolean).join(' ');
            if (style.caps === 'all') c.textTransform = 'uppercase'; else if (style.caps === 'small') c.fontVariantCaps = 'small-caps';
            if (style.color) c.color = css(style.color);
            if (style.back) c.background = css(style.back);
            if (style.apart) c.letterSpacing = fine(style.apart) + 'px';
            if (raised) { c.verticalAlign = fine(raised * style.size * scale) + 'px'; c.lineHeight = '0'; }
            const family = style.font ?? fontFamily('+mn-lt', look);
            if (family) { c.fontFamily = family; families.add(family); }
            line.append(span); said = true;
          };
          const piece = node => {
            const props = kid(node, 'rPr'), style = { ...usual, ...runLook(props, look) };
            switch (node.localName) {
              case 'r': case 'fld': add(kid(node, 't')?.textContent.replace(/[\v\n]/g, '\n'), style, props); break;
              case 'br': line.append(el('br')); most = Math.max(most, style.size); break;
              case 'AlternateContent': for (const child of (kid(node, 'Choice') ?? kid(node, 'Fallback'))?.children ?? []) piece(child); break;
              case 'm': case 'oMath': case 'oMathPara': add(formula(node), { ...style, i: true }); break;
            }
          };
          for (const node of p.children) piece(node);
          if (!said) { most = Math.max(most, runLook(kid(p, 'endParaRPr'), look).size ?? usual.size); line.append(el('br')); }
          const { bullet, height } = look0, strong = (height?.part ?? 1) - less;
          line.style.fontSize = length(most);
          line.style.lineHeight = height?.px !== undefined ? fine(height.px * scale) + 'px' : String(fine(Math.max(strong, .1) * 1.2));
          const gap = space => space ? space.px !== undefined ? space.px * scale * (1 - less) : space.part * most * scale * 1.2 * (1 - less) : 0;
          if (index) line.style.marginTop = fine(gap(look0.before)) + 'px';
          if (index < paragraphs.length - 1) line.style.marginBottom = fine(gap(look0.after)) + 'px';
          if (look0.align) line.style.textAlign = look0.align;
          if (look0.rtl) line.dir = 'rtl';
          if (look0.margin) line.style.paddingInlineStart = fine(look0.margin) + 'px';
          if (look0.indent) line.style.textIndent = fine(look0.indent) + 'px';
          counts.length = Math.min(counts.length, depth + 1);
          if (bullet && said) {
            let text;
            if (bullet.number) { const last = counts[depth]; counts[depth] = { type: bullet.number, n: last?.type === bullet.number ? last.n + 1 : bullet.from }; text = numberText(bullet.number, counts[depth].n); }
            else { text = bulletText(bullet.char, look0.bulletFont); counts[depth] = null; }
            const mark = el('span', 'mark', text), first = line.querySelector('span'), indent = look0.indent < 0 ? -look0.indent : 0;
            mark.style.minWidth = fine(indent) + 'px';
            mark.style.fontSize = length((parseFloat(/\* ([\d.]+)px/.exec(first?.style.fontSize)?.[1]) / scale || most) * (look0.bulletSize ?? 1));
            const color = look0.bulletColor; mark.style.color = color ? css(color) : first?.style.color ?? '';
            if (bullet.number && first) mark.style.fontFamily = first.style.fontFamily;
            line.prepend(mark);
          } else if (said) counts[depth] = null;
          inner.append(line);
        }
        box.append(inner);
        box.missingFont = [...families].some(family => !hasFont(family));
        return box;
      }

      // A shape: its outline, what fills it, and its text.
      async function shape(node, space, { frame, text = true } = {}) {
        room();
        const ph = frame ? null : find(kid(node, 'nvSpPr') ?? kid(node, 'nvPicPr'), 'ph'), holder = ph && { type: attr(ph, 'type') ?? 'obj', idx: attr(ph, 'idx') };
        const same = { ctrTitle: 'title', subTitle: 'body', obj: 'body' }, chain = [];
        if (holder) {
          const above = plan?.holders.find(h => holder.idx != null && h.idx === holder.idx) ?? plan?.holders.find(h => h.type === holder.type) ?? plan?.holders.find(h => (same[h.type] ?? h.type) === (same[holder.type] ?? holder.type));
          const type = above && holder.type === 'obj' ? above.type : holder.type; holder.type = type;
          const top = base?.holders.find(h => h.type === type) ?? base?.holders.find(h => h.type === (same[type] ?? (['title', 'dt', 'ftr', 'sldNum'].includes(type) ? type : 'body')));
          if (top) chain.push(top.node);
          if (above) chain.push(above.node);
        }
        chain.push(node);
        const props = [...chain].reverse().map(n => kid(n, 'spPr')), style = kid(node, 'style');
        const first = pick => { for (const p of props) { const found = pick(p); if (found) return found; } return null; };
        let spot = frame ?? first(p => spotOf(kid(p, 'xfrm')));
        if (!spot) return null;
        spot = inside(spot, space);
        const { w, h } = spot, box = boxAt(spot);
        const geometry = first(p => kid(p, 'custGeom') ?? kid(p, 'prstGeom')), isPicture = node.localName === 'pic';
        const outlines = geometry?.localName === 'custGeom' ? custom(geometry, w, h) : preset(attr(geometry, 'prst') ?? 'rect', w, h, adjustments(geometry));
        const ref = refer(style, 'fillRef');
        const fill = isPicture ? { picture: kid(node, 'blipFill'), links: look.links } : flag(node, 'useBgFill') && look.ground ? look.ground : first(p => fillIn(p, look)) ?? (ref && fillIn(ref.node, look, ref.own));
        const stroke = first(p => kid(p, 'ln') && (fillIn(kid(p, 'ln'), look) || p === props[0]) ? { line: strokeOf(p, style) } : null)?.line ?? (kid(props[0], 'ln') ? null : strokeOf(null, style));
        if ((fill && !fill.none) || stroke) {
          const defs = draw('defs'), image = fill?.picture && await imageOf(fill, w, h), art = draw('svg', { width: fine(Math.max(w, 1)), height: fine(Math.max(h, 1)), 'aria-hidden': 'true' }, defs);
          const paint = fill?.picture ? 'none' : await paintOf(fill, w, h, defs);
          if (image?.node) {
            const id = 'c' + ++ids;
            defs.append(draw('clipPath', { id }, ...outlines.filter(o => o.fill).map(({ d }) => draw('path', { d }))));
            if (attr(geometry, 'prst') !== 'rect' || kid(fill.picture, 'srcRect') || kid(kid(fill.picture, 'stretch'), 'fillRect')?.attributes.length) image.node.setAttribute('clip-path', 'url(#' + id + ')');
            art.append(image.node);
          } else if (image?.missing) box.append(el('span', 'missing', image.missing));
          for (const { d, fill: filled, line } of outlines) {
            const { ends, ...pens } = (line && stroke) || {};
            const path = draw('path', { d, fill: filled ? paint : 'none', 'fill-rule': 'evenodd', ...pens });
            if (w + h < 2) continue;
            if (ends?.[0]) path.setAttribute('marker-start', endMark(ends[0], stroke, defs));
            if (ends?.[1]) path.setAttribute('marker-end', endMark(ends[1], stroke, defs));
            if ((filled && paint !== 'none') || (line && stroke)) art.append(path);
          }
          const effects = first(p => kid(p, 'effectLst')) ?? kid(kid(kid(base?.formats, 'effectStyleLst')?.children[Number(attr(kid(style, 'effectRef'), 'idx')) - 1], 'effectLst'), 'outerShdw')?.parentNode, shadow = kid(effects, 'outerShdw');
          if (shadow && art.childNodes.length > 1) {
            const far = px(attr(shadow, 'dist')), way = Number(attr(shadow, 'dir') ?? 0) / 60_000 * Math.PI / 180, dark = colorIn(shadow, look, colorIn(kid(style, 'effectRef'), look));
            if (dark) box.style.filter = `drop-shadow(${fine(far * Math.cos(way))}px ${fine(far * Math.sin(way))}px ${fine(within(px(attr(shadow, 'blurRad')) / 2, 0, 50))}px ${css(dark)})`;
          }
          if (spot.flipH || spot.flipV) art.style.transform = 'scale(' + (spot.flipH ? -1 : 1) + ',' + (spot.flipV ? -1 : 1) + ')';
          box.prepend(art);
          const alt = isPicture && attr(find(kid(node, 'nvPicPr'), 'cNvPr'), 'descr');
          if (alt) { box.setAttribute('role', 'img'); box.setAttribute('aria-label', alt.slice(0, 500)); }
        }
        const words = text && kid(node, 'txBody');
        if (words) {
          const ink = colorIn(kid(style, 'fontRef'), look), own = textOf(words, { base: textBase(holder, chain, ink), ink, props: [...chain].reverse().map(n => kid(kid(n, 'txBody'), 'bodyPr')), w, h });
          if (own) {
            const area = spotOf(kid(node, 'txXfrm')); // SmartArt keeps its text's place apart
            if (area && space) { const at = inside(area, space); Object.assign(own.style, { left: fine(at.x - spot.x) + 'px', top: fine(at.y - spot.y) + 'px', right: 'auto', bottom: 'auto', width: fine(at.w) + 'px', height: fine(at.h) + 'px' }); }
            else { const room = geometry?.localName === 'prstGeom' && textRoom(attr(geometry, 'prst'), w, h, adjustments(geometry)); if (room) Object.assign(own.style, { left: fine(room[0]) + 'px', top: fine(room[1]) + 'px', right: fine(room[2]) + 'px', bottom: fine(room[3]) + 'px' }); }
            if (spot.flipV) own.style.transform = 'rotate(180deg)';
            box.append(own);
          }
        }
        return box.childNodes.length ? box : null;
      }

      async function group(node, space) {
        const xfrm = kid(kid(node, 'grpSpPr'), 'xfrm'), raw = spotOf(xfrm), from = kid(xfrm, 'chOff'), ext = kid(xfrm, 'chExt');
        if (!raw) return shapes(node, space);
        const spot = inside(raw, space), box = boxAt(spot), [cw, ch] = [px(attr(ext, 'cx')), px(attr(ext, 'cy'))];
        const before = look.groupFill;
        look.groupFill = fillIn(kid(node, 'grpSpPr'), look) ?? before;
        box.append(...await shapes(node, { x: px(attr(from, 'x')), y: px(attr(from, 'y')), sx: cw ? spot.w / cw : 1, sy: ch ? spot.h / ch : 1, w: spot.w, h: spot.h, flipH: spot.flipH, flipV: spot.flipV }));
        look.groupFill = before;
        return [box];
      }

      function tableStyle(props) {
        const id = kid(props, 'tableStyleId')?.textContent.trim(), sheet = tableStyles.get(id), on = name => !!flag(props, name);
        const tint = (c, v) => c && c.map((n, i) => i < 3 ? gamma(within(1 - (1 - linear(n)) * v)) : n), named = name => look.scheme[look.map[name] ?? name];
        const sections = (r, c, rows, columns) => ['wholeTbl', on('bandRow') && !(on('firstRow') && !r) && ((r - (on('firstRow') ? 1 : 0)) % 2 ? 'band2H' : 'band1H'), on('bandCol') && (c % 2 ? 'band2V' : 'band1V'),
          on('firstCol') && !c && 'firstCol', on('lastCol') && c === columns - 1 && 'lastCol', on('lastRow') && r === rows - 1 && 'lastRow', on('firstRow') && !r && 'firstRow'].filter(Boolean);
        return (r, c, rows, columns) => {
          const out = { edges: {}, run: {} };
          for (const name of sections(r, c, rows, columns)) {
            if (sheet) {
              const from = kid(sheet, name), cell = kid(from, 'tcStyle'), text = kid(from, 'tcTxStyle'), fill = fillIn(kid(cell, 'fill'), look) ?? (() => { const ref = refer(cell, 'fillRef'); return ref && fillIn(ref.node, look, ref.own); })();
              if (fill) out.fill = fill;
              for (const edge of kid(cell, 'tcBdr')?.children ?? []) { const line = strokeOf(edge, null); if (line || kid(edge, 'ln')) out.edges[edge.localName] = line; }
              if (attr(text, 'b') === 'on') out.run.b = true;
              const color = colorIn(text, look) ?? colorIn(kid(text, 'fontRef'), look); if (color) out.run.color = color;
            } else if (id === tableGrid) { if (name === 'wholeTbl') for (const edge of ['left', 'right', 'top', 'bottom', 'insideH', 'insideV']) out.edges[edge] = { stroke: css(named('tx1')), 'stroke-width': 1.33 }; }
            else if (tableAccents[id]) {
              const accent = named(tableAccents[id]), strong = ['firstRow', 'lastRow', 'firstCol', 'lastCol'].includes(name);
              if (name === 'wholeTbl') { out.fill = { color: tint(accent, .2) }; out.run.color = named('dk1'); for (const edge of ['left', 'right', 'top', 'bottom', 'insideH', 'insideV']) out.edges[edge] = { stroke: css(named('lt1')), 'stroke-width': 1.33 }; }
              else if (/^band1/.test(name)) out.fill = { color: tint(accent, .4) };
              else if (strong) { out.fill = { color: accent }; out.run = { b: true, color: named('lt1') }; }
            }
          }
          return out;
        };
      }
      function table(node, spot) {
        const looks = tableStyle(kid(node, 'tblPr')), columns = kids(kid(node, 'tblGrid'), 'gridCol').slice(0, 200).map(c => px(attr(c, 'w'))), rows = kids(node, 'tr');
        const total = columns.reduce((a, b) => a + b, 0) || 1, out = el('table'), widths = el('colgroup');
        for (const c of columns) { const col = el('col'); col.style.width = fine(c / total * 100) + '%'; widths.append(col); }
        out.append(widths);
        for (const [r, row] of rows.entries()) {
          const tr = el('tr');
          tr.style.height = fine(px(attr(row, 'h'))) + 'px';
          for (const [c, cell] of kids(row, 'tc').entries()) {
            room();
            if (flag(cell, 'hMerge') || flag(cell, 'vMerge')) continue;
            const td = el('td'), props = kid(cell, 'tcPr'), style = looks(r, c, rows.length, columns.length), across = within(Number(attr(cell, 'gridSpan')) || 1, 1, 200), down = within(Number(attr(cell, 'rowSpan')) || 1, 1, 1000);
            if (across > 1) td.colSpan = across;
            if (down > 1) td.rowSpan = down;
            const fill = fillIn(props, look) ?? style.fill;
            if (fill?.color && !fill.none) td.style.background = css(fill.color);
            td.style.padding = [['marT', 45_720], ['marR', 91_440], ['marB', 45_720], ['marL', 91_440]].map(([name, usual]) => fine(px(attr(props, name) ?? usual)) + 'px').join(' ');
            td.style.verticalAlign = { ctr: 'middle', b: 'bottom' }[attr(props, 'anchor')] ?? 'top';
            for (const [edge, name, outer, inner, last] of [['Left', 'lnL', 'left', 'insideV', !c], ['Right', 'lnR', 'right', 'insideV', c + across >= columns.length], ['Top', 'lnT', 'top', 'insideH', !r], ['Bottom', 'lnB', 'bottom', 'insideH', r + down >= rows.length]]) {
              const own = kid(props, name);
              let line = style.edges[last ? outer : inner] ?? (last ? null : style.edges[outer] && name === 'lnB' ? style.edges[outer] : null);
              if (own) { const ink = fillIn(own, look); if (ink) line = ink.none ? null : { stroke: css(ink.color), 'stroke-width': Math.max(px(attr(own, 'w') ?? 12_700), .75) }; }
              if (line) td.style['border' + edge] = fine(line['stroke-width']) + 'px solid ' + line.stroke;
            }
            const words = textOf(kid(cell, 'txBody'), { base: n => over(level(presetText, n), { run: style.run }), props: [], plain: true });
            if (words) td.append(words);
            tr.append(td);
          }
          out.append(tr);
        }
        const box = boxAt(spot);
        box.append(out);
        return box;
      }

      // Charts, from the values PowerPoint saved with them: bars, lines, areas, pies and points.
      async function chart(target, spot) {
        const root = await zip.xml(target), plot = find(root, 'plotArea'), box = boxAt(spot), { w, h } = spot;
        const kind = plot && [...plot.children].filter(c => /^(bar|bar3D|line|line3D|area|area3D|pie|pie3D|doughnut|scatter)Chart$/.test(c.localName));
        if (!kind?.length || w < 40 || h < 40) { box.append(el('span', 'missing', 'Chart')); return box; }
        const points = node => { const cache = find(node, 'numCache') ?? find(node, 'strCache') ?? find(node, 'numLit') ?? find(node, 'strLit'), out = []; for (const pt of kids(cache, 'pt').slice(0, 2000)) { const i = Number(attr(pt, 'idx')); if (i >= 0 && i < 2000) out[i] = kid(pt, 'v')?.textContent ?? ''; } return out; };
        const accent = i => look.scheme['accent' + (i % 6 + 1)] ?? [120, 120, 120, 1];
        const series = kind.flatMap(group => kids(group, 'ser').slice(0, 50).map(s => ({ s, group, type: group.localName.replace(/3D|Chart/g, '') }))).map(({ s, group, type }, i) => {
          const props = kid(s, 'spPr'), line = fillIn(kid(props, 'ln'), look);
          return { type, group, name: points(kid(s, 'tx')).join(' ') || 'Series ' + (i + 1), labels: points(kid(s, 'cat') ?? kid(s, 'xVal')), values: Array.from(points(kid(s, 'val') ?? kid(s, 'yVal')), v => v == null || v === '' ? null : Number(v)).map(v => Number.isFinite(v) ? v : null),
            color: (type === 'line' && line?.color) || fillIn(props, look)?.color || line?.color || accent(i), own: new Map(kids(s, 'dPt').map(d => [Number(val(d, 'idx')), fillIn(kid(d, 'spPr'), look)?.color])) };
        });
        const text = colorIn(find(find(root, 'txPr'), 'solidFill'), look) ?? look.scheme[look.map.tx1 ?? 'dk1'] ?? [0, 0, 0, 1], ink = css(text), soft = css([...text.slice(0, 3), .18]), size = within(h / 24, 9, 16);
        const art = draw('svg', { width: fine(w), height: fine(h), 'font-size': fine(size), fill: ink, 'font-family': fontFamily('+mn-lt', look) }), words = (t, x, y, anchor = 'middle', more = {}) => art.append(draw('text', { x: fine(x), y: fine(y), 'text-anchor': anchor, ...more }, String(t).slice(0, 80)));
        const title = [...find(kid(root, 'chart'), 'title')?.getElementsByTagNameNS('*', 't') ?? []].map(t => t.textContent).join('') || (series.length === 1 && find(root, 'autoTitleDeleted') && val(kid(root, 'chart'), 'autoTitleDeleted') !== '1' ? series[0].name : '');
        let top = size * .8, low = h - size * .6;
        if (title) { words(title, w / 2, size * 1.6, 'middle', { 'font-size': fine(size * 1.25) }); top = size * 2.6; }
        const round = ['pie', 'doughnut'].includes(series[0]?.type), labels = series.reduce((most, s) => s.labels.length > most.length ? s.labels : most, []);
        const colorOf = (s, i) => css(s.own.get(i) ?? (round ? accent(i) : s.color));
        const keys = round ? series[0].values.map((_, i) => [labels[i] ?? i + 1, colorOf(series[0], i)]) : series.map(s => [s.name, css(s.color)]);
        if (find(root, 'legend') && keys.length) {
          const wide = keys.map(([t]) => Math.min(String(t).length, 30) * size * .55 + size * 2.2), all = wide.reduce((a, b) => a + b, 0), shrink = Math.min(1, w * .96 / all);
          let x = (w - all * shrink) / 2;
          for (const [i, [name, color]] of keys.entries()) { art.append(draw('rect', { x: fine(x), y: fine(low - size * .75), width: fine(size * .7), height: fine(size * .7), fill: color })); words(String(name).slice(0, Math.max(3, Math.floor(30 * shrink))), x + size, low, 'start'); x += wide[i] * shrink; }
          low -= size * 1.8;
        }
        if (round) {
          const values = series[0].values.map(v => Math.max(v ?? 0, 0)), sum = values.reduce((a, b) => a + b, 0) || 1, r = Math.max(Math.min(w * .9, low - top) / 2, 5), cx = w / 2, cy = (top + low) / 2, hole = series[0].type === 'doughnut' ? r * within(Number(val(series[0].group, 'holeSize') ?? 50) / 100, .1, .9) : 0;
          let from = -90;
          for (const [i, v] of values.entries()) {
            if (!v) continue;
            const sweep = v / sum * 360, at = (deg, radius) => [cx + radius * Math.cos(deg * Math.PI / 180), cy + radius * Math.sin(deg * Math.PI / 180)], start = at(from, r), back = at(from + sweep, hole);
            art.append(draw('path', { d: 'M' + start.map(fine).join(' ') + arc(r, r, from, sweep, ...start).d + 'L' + back.map(fine).join(' ') + (hole ? arc(hole, hole, from + sweep, -sweep, ...back).d : '') + 'Z', fill: colorOf(series[0], i), stroke: css(look.scheme[look.map.bg1 ?? 'lt1']) ?? '#fff', 'stroke-width': 1.5 }));
            if (sweep > 14) words(Math.round(v / sum * 100) + '%', ...at(from + sweep / 2, (r + hole) / 2 + (hole ? 0 : r * .12)), 'middle', { fill: '#fff', dy: '.35em' });
            from += sweep;
          }
        } else if (series.length) {
          const flat = series.some(s => s.type === 'bar' && val(s.group, 'barDir') === 'bar'), grouping = s => val(s.group, 'grouping'), full = series.some(s => grouping(s) === 'percentStacked'), stacked = full || series.some(s => grouping(s) === 'stacked');
          const n = Math.max(1, ...series.map(s => s.values.length)), scatter = series[0].type === 'scatter', sums = Array.from({ length: n }, (_, i) => series.reduce((a, s) => a + Math.abs(s.values[i] ?? 0), 0) || 1);
          const value = (s, i) => (s.values[i] ?? 0) / (full ? sums[i] / 100 : 1), tops = [], lows = [];
          for (let i = 0; i < n; i++) { if (stacked) { let up = 0, down = 0; for (const s of series) { const v = value(s, i); if (v > 0) up += v; else down += v; } tops.push(up); lows.push(down); } else for (const s of series) { tops.push(value(s, i)); lows.push(value(s, i)); } }
          const axes = [...plot.children].filter(c => c.localName === 'valAx'), fixed = name => { const v = Number(val(kid(axes.at(-1), 'scaling'), name) ?? NaN); return Number.isFinite(v) ? v : null; };
          let high = fixed('max') ?? Math.max(0, ...tops), bottom = fixed('min') ?? Math.min(0, ...lows);
          if (!(high > bottom)) high = bottom + 1;
          const rough = (high - bottom) / 5, ten = 10 ** Math.floor(Math.log10(rough)), step = [1, 2, 2.5, 5, 10].find(m => m * ten >= rough) * ten;
          high = Math.ceil(high / step - 1e-9) * step; bottom = Math.floor(bottom / step + 1e-9) * step;
          const show = v => (Math.abs(v) >= 1e4 ? v.toLocaleString('en-US', { notation: 'compact' }) : Number(v.toPrecision(6)).toLocaleString('en-US')) + (full ? '%' : '');
          const names = i => labels[i] ?? String(i + 1), long = Math.min(Math.max(...Array.from({ length: n }, (_, i) => String(names(i)).length)), 24);
          const left = size * (flat ? long * .55 + 1.2 : show(high).length * .6 + 1.2), right = w - size, foot = low - size * 1.6, along = flat ? foot - top : right - left;
          const put = v => { const t = (v - bottom) / (high - bottom); return flat ? left + t * (right - left) : foot - t * (foot - top); };
          for (let k = 0; k <= Math.round((high - bottom) / step) && k < 40; k++) { const v = bottom + k * step, at = fine(put(v)); art.append(draw('path', { d: flat ? `M${at} ${fine(top)}V${fine(foot)}` : `M${fine(left)} ${at}H${fine(right)}`, stroke: soft })); if (flat) words(show(v), at, foot + size * 1.3); else words(show(v), left - size * .5, at, 'end', { dy: '.35em' }); }
          const slot = along / n, xs = scatter ? series.flatMap(s => s.labels.map(Number)).filter(Number.isFinite) : [], x0 = Math.min(0, ...xs), x1 = Math.max(...xs, x0 + 1), centre = i => (flat ? foot - slot * (i + .5) : left + slot * (i + .5)), every = flat ? Math.ceil(size * 1.3 / slot) : Math.ceil(long * size * .58 / slot);
          if (!scatter) for (let i = 0; i < n; i += every) { const t = String(names(i)).slice(0, 24); if (flat) words(t, left - size * .5, centre(i), 'end', { dy: '.35em' }); else words(t, centre(i), foot + size * 1.3); }
          else for (let k = 0; k <= 5; k++) words(show(x0 + k * (x1 - x0) / 5), left + k * along / 5, foot + size * 1.3);
          const bars = series.filter(s => s.type === 'bar'), gap = within(Number(val(bars[0]?.group, 'gapWidth') ?? 150) / 100, 0, 5), across = stacked ? 1 : Math.max(bars.length, 1), thick = slot / (across + gap), up = Array(n).fill(0), down = Array(n).fill(0);
          for (const s of [...series].sort((a, b) => ['area', 'bar', 'line', 'scatter'].indexOf(a.type) - ['area', 'bar', 'line', 'scatter'].indexOf(b.type))) {
            const spots = [], floor = [];
            for (let i = 0; i < s.values.length; i++) {
              room();
              const v = value(s, i), pile = v < 0 ? down : up, from = stacked ? pile[i] : Math.max(bottom, Math.min(0, high)), to = stacked ? (pile[i] += v) : v;
              if (s.values[i] === null) continue;
              if (s.type === 'bar') {
                const at = centre(i) - thick * across / 2 + (stacked ? 0 : (flat ? across - 1 - bars.indexOf(s) : bars.indexOf(s)) * thick), a = put(from), b = put(to), begin = Math.min(a, b), deep = Math.abs(a - b);
                art.append(draw('rect', flat ? { x: fine(begin), y: fine(at), width: fine(deep), height: fine(thick * .96), fill: colorOf(s, i) } : { x: fine(at), y: fine(begin), width: fine(thick * .96), height: fine(deep), fill: colorOf(s, i) }));
              } else { const x = scatter ? left + (Number(s.labels[i] ?? i + 1) - x0) / (x1 - x0) * along : centre(i); if (Number.isFinite(x)) { spots.push([fine(x), fine(put(to))]); floor.unshift([fine(x), fine(put(from))]); } }
            }
            if (!spots.length) continue;
            if (s.type === 'area') art.append(draw('path', { d: 'M' + [...spots, ...floor].map(p => p.join(' ')).join('L') + 'Z', fill: css(s.color) }));
            else {
              if (s.type === 'line' || val(s.group, 'scatterStyle') !== 'lineMarker') art.append(draw('path', { d: 'M' + spots.map(p => p.join(' ')).join('L'), fill: 'none', stroke: css(s.color), 'stroke-width': 2.5, 'stroke-linejoin': 'round' }));
              if (s.type === 'scatter' || spots.length < 40) for (const [cx, cy] of spots) art.append(draw('circle', { cx, cy, r: 3.5, fill: css(s.color) }));
            }
          }
          art.append(draw('path', { d: flat ? `M${fine(put(Math.max(bottom, 0)))} ${fine(top)}V${fine(foot)}` : `M${fine(left)} ${fine(put(Math.max(bottom, 0)))}H${fine(right)}`, stroke: ink, 'stroke-opacity': .5 }));
        }
        box.append(art);
        box.setAttribute('role', 'img'); box.setAttribute('aria-label', title ? 'Chart: ' + title.slice(0, 200) : 'Chart');
        return box;
      }

      // What isn't a shape itself: tables, charts, SmartArt (whose drawing PowerPoint saves too) and embedded objects.
      async function frame(node, space) {
        const raw = spotOf(kid(node, 'xfrm'));
        if (!raw) return null;
        const spot = inside(raw, space), grid = find(node, 'tbl'), target = attr(find(node, 'chart'), 'id'), diagram = find(node, 'relIds'), inner = find(node, 'pic');
        if (grid) return table(grid, spot);
        if (target && look.links[target] && !look.links[target].external) return chart(look.links[target].target, spot);
        if (diagram) {
          const data = look.links[attr(diagram, 'dm')], model = data && await zip.xml(data.target), link = look.links[attr(find(model, 'dataModelExt'), 'relId')] ?? Object.values(look.links).find(l => l.type === 'diagramDrawing'), drawing = link && await zip.xml(link.target);
          if (drawing) {
            const box = boxAt(spot), before = look.links;
            look.links = await zip.links(link.target);
            box.append(...await shapes(kid(drawing, 'spTree'), { x: 0, y: 0, sx: raw.w ? spot.w / raw.w : 1, sy: raw.h ? spot.h / raw.h : 1, w: spot.w, h: spot.h }));
            look.links = before;
            return box;
          }
        }
        if (inner) return shape(inner, null, { frame: spot });
        const box = boxAt(spot);
        box.append(el('span', 'missing', diagram ? 'Diagram' : 'Object'));
        return box;
      }

      let depth = 0;
      async function shapes(tree, space, { holders: withHolders = true } = {}) {
        const out = [];
        if (!tree || depth > 20) return out;
        depth++;
        for (const node of tree.children) {
          if (flag(find([...node.children].find(c => /^nv.*Pr$/.test(c.localName)), 'cNvPr'), 'hidden')) continue;
          if (!withHolders && find([...node.children].find(c => /^nv.*Pr$/.test(c.localName)), 'ph')) continue;
          switch (node.localName) {
            case 'sp': case 'pic': case 'cxnSp': out.push(await shape(node, space)); break;
            case 'grpSp': out.push(...await group(node, space)); break;
            case 'graphicFrame': out.push(await frame(node, space)); break;
            // Newer things (ink, formulas) come with a picture of themselves for programs that don't know them.
            case 'AlternateContent': {
              const old = await shapes(kid(node, 'Fallback'), space, { holders: withHolders }), whole = old.length && !old.some(n => n.querySelector('.missing'));
              const real = whole ? [] : await shapes(kid(node, 'Choice'), space, { holders: withHolders });
              out.push(...(real.length ? real : old));
              break;
            }
          }
        }
        depth--;
        return out.filter(Boolean);
      }

      const stage = el('div', 'stage'), tree = node => kid(kid(node, 'cSld'), 'spTree');
      stage.style.width = width + 'px'; stage.style.height = height + 'px';
      stage.style.color = css(look.scheme[look.map.tx1 ?? 'dk1'] ?? [0, 0, 0, 1]);
      stage.style.background = css(look.scheme[look.map.bg1 ?? 'lt1']) ?? '#fff';
      for (const from of [{ root, links }, plan, base]) {
        const bg = kid(kid(from?.root, 'cSld'), 'bg');
        if (!bg) continue;
        look.links = from.links;
        const ref = kid(bg, 'bgRef'), own = ref && colorIn(ref, look), index = Number(attr(ref, 'idx'));
        const fill = fillIn(kid(bg, 'bgPr'), look) ?? (index > 1000 ? fillIn(formats('bgFillStyleLst', index - 1001), look, own) : null) ?? (own && { color: own });
        look.ground = fill;
        if (fill && !fill.none) {
          const defs = draw('defs'), art = draw('svg', { width, height, 'aria-hidden': 'true' }, defs), themed = fill.picture && ref;
          const image = fill.picture && !themed && await imageOf(fill, width, height);
          if (image?.node) art.append(image.node); else if (!fill.picture) art.append(draw('rect', { width, height, fill: await paintOf(fill, width, height, defs) }));
          else if (own) art.append(draw('rect', { width, height, fill: css(own) }));
          stage.append(art);
        }
        break;
      }
      const upper = flag(root, 'showMasterSp') !== false, lower = upper && flag(plan?.root, 'showMasterSp') !== false;
      for (const [from, use] of [[base, lower], [plan, upper]]) if (from && use) { look.links = from.links; stage.append(...await shapes(tree(from.root), null, { holders: false })); }
      look.links = links;
      stage.append(...await shapes(tree(root), null));
      return stage;
    }

    // Text in a font this device lacks can come out larger than its box: it is made to fit.
    const textEnd = inner => { const last = [...inner.children].findLast(line => line.textContent.trim()); return last ? last.offsetTop - inner.firstChild.offsetTop + last.offsetHeight : 0; }; // blank lines after the text don't count
    function settle(stage) {
      for (const box of stage.querySelectorAll('.text:not(.plain)')) {
        if (!box.missingFont) continue;
        const inner = box.firstChild, tall = () => box.classList.contains('unwrapped') ? inner.scrollWidth > box.offsetWidth + 2 : textEnd(inner) > box.clientHeight - parseFloat(box.style.paddingTop) - parseFloat(box.style.paddingBottom) + 2;
        for (let fit = 1; fit > .7 && tall(); fit -= .05) box.style.setProperty('--fit', fine(fit - .05));
      }
    }
    const box = el('div', 'slides'), waiting = new Set();
    const resize = () => box.style.setProperty('--scale', box.firstChild.clientWidth / width);
    async function show(sheet, target) {
      try { const stage = await slide(target); sheet.replaceChildren(stage); settle(stage); }
      catch (error) { if (!(error instanceof Problem)) console.error(error); sheet.replaceChildren(el('p', 'say', error instanceof Problem ? error.message : 'This slide can’t be shown.')); }
    }
    const seen = new IntersectionObserver(changes => {
      for (const { target, isIntersecting } of changes) if (isIntersecting && waiting.delete(target)) { seen.unobserve(target); show(target, shown[target.dataset.slide - 1].target); }
    }, { rootMargin: '600px' });
    for (let n = 1; n <= shown.length; n++) {
      const sheet = el('section', 'slide');
      sheet.dataset.slide = n; sheet.style.aspectRatio = width + ' / ' + height;
      sheet.setAttribute('aria-label', 'Slide ' + n + ' of ' + all.length);
      box.append(sheet); waiting.add(sheet);
    }
    if (!shown.length) return say('This presentation has no slides.');
    view().replaceChildren(box);
    resize();
    new ResizeObserver(resize).observe(box);
    waiting.delete(box.firstChild);
    await show(box.firstChild, shown[0].target);
    if (all.length > shown.length) view().append(note('The first ' + shown.length + ' of ' + count(all.length) + ' slides are shown.'));
    for (const sheet of waiting) seen.observe(sheet);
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
      await { word, slides, sheet, csv, pdf }[kind](bytes);
    } catch (error) {
      if (!(error instanceof Problem)) console.error(error);
      say(error instanceof Problem ? error.message : damaged().message);
    }
    document.body.dataset.done = 'true';
  });
})();
