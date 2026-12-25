// Writes the small files tools/files-test.cjs previews into a folder: good ones, and ones made to misbehave.
const { symlinkSync, truncateSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { crc32, deflateRawSync } = require('node:zlib');

// A zip of { name: text or bytes }. Names are written as they are, so one may try to leave its folder.
function zip(files) {
  const parts = [], list = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content), packed = deflateRawSync(data), title = Buffer.from(name);
    const head = Buffer.alloc(30), entry = Buffer.alloc(46);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(8, 8);
    head.writeUInt32LE(crc32(data), 14); head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(title.length, 26);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); head.copy(entry, 6, 4, 30); entry.writeUInt32LE(at, 42);
    parts.push(head, title, packed); list.push(entry, title);
    at += 30 + title.length + packed.length;
  }
  const directory = Buffer.concat(list), end = Buffer.alloc(22), count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}
const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = links => X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + links.map(([id, type, target, mode]) =>
  `<Relationship Id="${id}" Type="${office}/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`).join('') + '</Relationships>';
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const W = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${office}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"`;
const image = (id, link = 'embed') => `<w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><a:blip r:${link}="${id}"/></wp:inline></w:drawing></w:r>`;
const text = (t, props = '') => `<w:r><w:rPr>${props}</w:rPr><w:t xml:space="preserve">${t}</w:t></w:r>`;
const p = (inner, props = '') => `<w:p><w:pPr>${props}</w:pPr>${inner}</w:p>`;
const docx = (body, links = [], more = {}) => zip({
  '_rels/.rels': rels([['r1', 'officeDocument', 'word/document.xml']]),
  'word/document.xml': X + `<w:document ${W}><w:body>${body}</w:body></w:document>`,
  'word/_rels/document.xml.rels': rels(links), ...more,
});

function report() {
  const item = (t, level = 0) => p(text(t), `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr>`);
  const cell = (t, props = '') => `<w:tc><w:tcPr>${props}</w:tcPr>${t == null ? '<w:p/>' : p(text(t))}</w:tc>`;
  return docx(p(text('Quarterly report'), '<w:pStyle w:val="Heading1"/>') +
    p(text('Sales were ') + text('up', '<w:b/>') + text(' this ') + text('quarter', '<w:i/><w:color w:val="C0392B"/>') + text('.') + '<w:r><w:footnoteReference w:id="2"/></w:r>') +
    p('<w:del><w:r><w:delText>Removed text</w:delText></w:r></w:del>' + '<w:ins>' + text('Added text') + '</w:ins>') +
    item('First') + item('Inside', 1) + item('Second') +
    `<w:tbl><w:tr>${cell('Region', '<w:shd w:fill="F0E4DC"/>')}${cell('Sales')}</w:tr><w:tr>${cell('North', '<w:vMerge w:val="restart"/>')}${cell('120')}</w:tr><w:tr>${cell(null, '<w:vMerge/>')}${cell('95')}</w:tr></w:tbl>` +
    p(image('img')) + p(`<w:hyperlink r:id="web">${text('Our site')}</w:hyperlink>`),
  [['styles', 'styles', 'styles.xml'], ['num', 'numbering', 'numbering.xml'], ['notes', 'footnotes', 'footnotes.xml'], ['img', 'image', 'media/image1.png'], ['web', 'hyperlink', 'https://example.com/', 'External']], {
    'word/styles.xml': X + `<w:styles ${W}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:sz w:val="36"/></w:rPr></w:style></w:styles>`,
    'word/numbering.xml': X + `<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1%2)"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
    'word/footnotes.xml': X + `<w:footnotes ${W}><w:footnote w:id="2">${p(text('Compared with last year.'))}</w:footnote></w:footnotes>`,
    'word/media/image1.png': pixel,
  });
}
// Script and HTML as text, a script run by a macro, an image on the web, an image outside the document, a file name
// outside the zip and an HTML part to import.
const hostile = () => docx(
  p(text('&lt;script&gt;parent.postMessage("hostile", "*")&lt;/script&gt;&lt;img src=x onerror=\'parent.postMessage("hostile","*")\'&gt;')) +
  p(image('remote', 'link')) + p(image('remote')) + p(image('escape')) + p(image('evil')) +
  p(`<w:hyperlink r:id="js">${text('Click me')}</w:hyperlink>`) + '<w:altChunk r:id="chunk"/>' + p(text('Still readable', '<w:color w:val="red;background:url(https://example.com/x)"/>')),
  [['remote', 'image', 'https://example.com/track.png', 'External'], ['escape', 'image', '../../../../../../etc/passwd.png'], ['evil', 'image', '../../evil.png'],
    ['js', 'hyperlink', 'javascript:parent.postMessage(&quot;hostile&quot;,&quot;*&quot;)', 'External'], ['chunk', 'aFChunk', 'chunk.html']],
  { '../../evil.png': pixel, '/etc/evil.png': pixel, 'word/chunk.html': '<script>parent.postMessage("hostile","*")</script>', 'word/vbaProject.bin': 'Sub AutoOpen()' });

function book() {
  const S = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${office}"`;
  return zip({
    '_rels/.rels': rels([['r1', 'officeDocument', 'xl/workbook.xml']]),
    'xl/workbook.xml': X + `<workbook ${S}><sheets><sheet name="Budget" sheetId="1" r:id="s1"/><sheet name="Secret" sheetId="2" state="hidden" r:id="s2"/><sheet name="Notes" sheetId="3" r:id="s2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': rels([['s1', 'worksheet', 'worksheets/sheet1.xml'], ['s2', 'worksheet', '/xl/worksheets/sheet2.xml'], ['t', 'sharedStrings', 'sharedStrings.xml'], ['y', 'styles', 'styles.xml']]),
    'xl/sharedStrings.xml': X + `<sst ${S}><si><t>Item</t></si><si><r><t>Re</t></r><r><t>nt</t></r></si><si><t>&lt;img src=x onerror=alert(1)&gt;</t></si></sst>`,
    'xl/styles.xml': X + `<styleSheet ${S}><numFmts><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd"/></numFmts><fonts><font/><font><b/></font></fonts><cellXfs><xf numFmtId="0" fontId="0"/><xf numFmtId="0" fontId="1"/><xf numFmtId="164" fontId="0"/><xf numFmtId="165" fontId="0"/><xf numFmtId="9" fontId="0"/></cellXfs></styleSheet>`,
    'xl/worksheets/sheet1.xml': X + `<worksheet ${S}><sheetData><row r="1"><c r="A1" t="s" s="1"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Cost</t></is></c><c r="C1" t="str"><v>Date</v></c></row>` +
      '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" s="2"><v>1234.5</v></c><c r="C2" s="3"><v>45658</v></c><c r="D2" s="4"><v>0.25</v></c></row>' +
      '<row r="4"><c r="A4" t="s"><v>2</v></c><c r="B4"><f>SUM(B2:B3)</f></c><c r="C4" t="b"><v>1</v></c></row></sheetData><mergeCells><mergeCell ref="C4:D4"/></mergeCells></worksheet>',
    'xl/worksheets/sheet2.xml': X + `<worksheet ${S}><sheetData><row><c t="inlineStr"><is><t>Second sheet</t></is></c></row></sheetData></worksheet>`,
  });
}
function pdfFile(objects, trailer = '') {
  let out = '%PDF-1.4\n';
  const at = objects.map((o, i) => { const from = out.length; out += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; return from; });
  const xref = out.length;
  return out + 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' + at.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>]${trailer} >>\nstartxref\n${xref}\n%%EOF\n`;
}
// A PDF of two pages, or one that says it needs a password.
function pdf(locked) {
  const stream = 'BT /F1 36 Tf 60 700 Td (Hello from a PDF) Tj ET 0.85 0.47 0.34 rg 60 560 200 80 re f';
  const objects = ['<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> >>', '<< /Type /Pages /Kids [3 0 R 3 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Filter /Standard /V 1 /R 2 /P -4 /O <${'11'.repeat(32)}> /U <${'22'.repeat(32)}> >>`];
  return pdfFile(objects, locked ? ' /Encrypt 6 0 R' : '');
}

// A scanned page: one fax-compressed (CCITT) picture, which PDF.js needs its WebAssembly decoder for.
function scan() {
  const image = Buffer.from('JqB4b//8ihf///yXH4IH6fhB+n/6f/p////+1/7X/teGF7XgwXj///H//gAgAg==', 'base64').toString('latin1');
  const draw = 'q 360 0 0 270 20 15 cm /I Do Q';
  return pdfFile(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Contents 4 0 R /Resources << /XObject << /I 5 0 R >> >> >>', `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
    `<< /Type /XObject /Subtype /Image /Width 64 /Height 48 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 64 /Rows 48 /BlackIs1 true >> /Length ${image.length} >>\nstream\n${image}\nendstream`]);
}

// folder: the project; outside: a folder beside it that a link in the project points to.
module.exports = function writeFixtures(folder, outside) {
  const good = report(), put = (name, data) => writeFileSync(join(folder, name), data);
  put('Quarterly report.docx', good);
  put('hostile.docx', hostile());
  put('bomb.docx', docx(p(text(' '.repeat(40e6)))));
  put('entities.docx', zip({ 'word/document.xml': `<!DOCTYPE x [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]><w:document ${W}><w:body>${p(text('&b;'))}</w:body></w:document>` }));
  put('damaged.docx', good.subarray(0, good.length / 2));
  put('locked.docx', Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(1000), Buffer.from('EncryptedPackage', 'utf16le'), Buffer.alloc(1000)]));
  put('budget.xlsx', book());
  put('data.csv', 'name;note;amount\nAda;"one; ""two""";1.5\nBob;<b>bold</b>;20\n');
  put('long.csv', 'n,square\n' + Array.from({ length: 3000 }, (_, i) => i + ',' + i * i).join('\n') + '\n');
  put('paper.pdf', pdf());
  put('locked.pdf', pdf(true));
  put('scan.pdf', Buffer.from(scan(), 'latin1'));
  put('page.html', '<!doctype html><title>Page</title><h1>A page</h1><script>document.body.append("script ran")</script>');
  put('pixel.png', pixel);
  put('slides.pptx', zip({ 'ppt/presentation.xml': '<p/>' }));
  put('huge.csv', 'a,b\n'); truncateSync(join(folder, 'huge.csv'), 26 * 1024 * 1024);
  put('notes.txt', 'not a document\n');
  writeFileSync(join(outside, 'private.docx'), good);
  symlinkSync(join(outside, 'private.docx'), join(folder, 'link.docx'));
  symlinkSync(outside, join(folder, 'linked'));
};
