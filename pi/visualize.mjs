// Texture's visualizer: lets Pi draw SVG and HTML widgets inline in a Texture chat. Texture loads this extension
// (pi --extension) only when it starts Pi itself, so the tools exist only where something can show what they draw.
// show_widget does nothing here: its fragment is in the call's arguments, which Texture renders (see widgetCard in
// renderer.js) and which the session keeps, so a widget comes back when the chat is reopened.

const core = `# Texture widgets

show_widget renders an SVG or HTML fragment inline in the chat, in a sandboxed frame that follows Texture's theme.

## The fragment
- A fragment only: no DOCTYPE, <html>, <head> or <body>. It starting with <svg makes it an SVG widget; anything else is HTML.
- Width: the chat column, about {WIDTH}. Height: the frame grows to fit what is in flow. Nothing scrolls inside it, so never use position: fixed, nested scrolling or the fullscreen API.
- Background: leave it transparent; the chat is behind the widget.
- Order for HTML: a short <style>, then the content, then <script>. Scripts run after the widget is shown.
- Keep state in JavaScript variables. Storage, cookies and network requests do not work.
- One widget per idea. Say in your reply what it shows; the widget supports the answer, it does not replace it.

## Libraries
These load from Texture's own copies; use exactly these tags, before the script that uses them:
- Chart.js 4: <script src="https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js"></script>
- D3 7: <script src="https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js"></script>
- topojson-client 3: <script src="https://cdn.jsdelivr.net/npm/topojson-client@3/dist/topojson-client.min.js"></script>
Map data: fetch or d3.json these URLs and they resolve locally: https://cdn.jsdelivr.net/npm/us-atlas@3/{states-10m,counties-10m,nation-10m,states-albers-10m,counties-albers-10m,nation-albers-10m}.json and https://cdn.jsdelivr.net/npm/world-atlas@2/{countries-110m,countries-50m,land-110m,land-50m}.json.
Nothing else loads: no other scripts, fonts, images or APIs. Embed data in the fragment; images only as data: URLs or inline SVG. There is no icon font; draw icons as small inline SVGs. Mermaid is not available; lay out diagrams as SVG.

## Talking to the chat
- sendPrompt(text): puts text in the user's message box for them to send. For actions that need you to answer ("Break down Q4 by region").
- openLink(url): opens an http(s) link in the browser. Plain <a href="https://..."> links do the same.
Filtering, sorting, toggling and arithmetic stay in local JavaScript.

## Theme
Colors switch with Texture's theme (dark or light, several palettes). Use these CSS variables, never hard-coded text colors:
- Surfaces: --surface-0 (the chat), --surface-1, --surface-2 (raised cards), --bg-neutral
- Text: --text-primary, --text-secondary, --text-muted
- Borders: --border, --border-strong, --border-stronger
- Status: --bg-X, --text-X, --border-X for X in accent, danger, success, warning
- Fonts: --font-sans, --font-voice (serif), --font-mono
- Layout: --radius (8px), --pad-sm/md/lg/xl, --gap-xs/sm/md/lg/xl
document.documentElement.dataset.mode is "dark" or "light" (it changes live with the theme; listen with the "texturetheme" event on window).
Canvas cannot read CSS variables: read them with getComputedStyle(document.documentElement).getPropertyValue('--text-secondary').
House style: flat fills, 0.5px borders, sentence case, font weights 400 and 500 only, no text under 11px, no gradients, shadows or emoji.

## Accessibility
- HTML widgets start with <h2 class="sr-only"> holding a one-sentence summary.
- An SVG has role="img" with <title> and <desc> as its first children.
- A canvas has role="img" and an aria-label with the key numbers.
- Every input has a <label>; results of actions go in an aria-live="polite" element.
- Custom clickable elements need role, tabindex="0" and Enter/Space handlers (an SVG <g class="node" onclick> gets them for you).
- Motion respects prefers-reduced-motion.
- Text the user supplied goes in with textContent, never innerHTML.
`;

const modules = {
  diagram: `## Diagrams (SVG)
- <svg width="100%" viewBox="0 0 {VIEW} H">: one unit is one pixel. H is the lowest element plus about 40.
- One <svg> per widget. SVG text does not wrap: break lines with <tspan x=".." dy="1.2em"> or shorten labels. Keep everything inside x 0..{VIEW}.
- Classes: t (14px text), ts (12px secondary), th (14px medium), box (neutral rectangle), node (clickable group with a hover effect), arr (connector line; add marker-end="url(#arrow)" for a head), leader (dashed leader line).
- Color ramps c-purple, c-teal, c-coral, c-pink, c-gray, c-blue, c-green, c-amber, c-red set fill, stroke and text color. Put one on the innermost <g> holding the shapes, or on the shape; it does not reach nested groups or <path>.
- Connectors are <line> or <path fill="none" class="arr">. Leave 30-60 units between boxes; boxes rx="8" stroke-width="0.5", at least 40 tall.
- Flowcharts run top to bottom or left to right; 3-8 boxes per row; label edges with ts text on the surface color.
- Use color for meaning (one ramp per kind of thing), gray for the rest.
Example:
<svg width="100%" viewBox="0 0 {VIEW} 124" role="img"><title>Request flow</title><desc>The client sends a request to the server.</desc>
<g class="node c-gray" onclick="sendPrompt('What does the client send?')"><rect x="120" y="40" width="160" height="44" rx="8" stroke-width="0.5"/><text class="th" x="200" y="62" text-anchor="middle" dominant-baseline="central">Client</text></g>
<line class="arr" x1="280" y1="62" x2="390" y2="62" marker-end="url(#arrow)"/>
<g class="node c-purple"><rect x="400" y="40" width="160" height="44" rx="8" stroke-width="0.5"/><text class="th" x="480" y="62" text-anchor="middle" dominant-baseline="central">Server</text></g></svg>
`,
  mockup: `## Mockups, cards and dashboards (HTML)
- Bare <button>, <input>, <select>, <textarea> and <input type="range"> are already styled; don't restyle them.
- Cards: background var(--surface-2); border 0.5px solid var(--border); border-radius 12px; padding 1rem 1.25rem.
- Type: 13px body, 15px/500 titles, 24-32px/500 for big numbers, --text-secondary for labels.
- Grids: display: grid with repeat(auto-fit, minmax(160px, 1fr)) so they fold on a phone.
- A mockup of an app screen sits in a card with a fixed min-height instead of filling the viewport.
Example:
<h2 class="sr-only">Contact card for Maya Rodriguez, VP of Engineering</h2>
<div style="background: var(--surface-2); border: 0.5px solid var(--border); border-radius: 12px; padding: 1rem 1.25rem;">
<p style="font-size: 15px; font-weight: 500; margin: 0;">Maya Rodriguez</p><p style="font-size: 13px; color: var(--text-secondary); margin: 0;">VP of Engineering</p></div>
`,
  interactive: `## Interactive explainers
- Controls first (sliders, toggles, buttons in a row), then what they change. Update on 'input', not 'change'.
- Show the current value next to each slider, rounded for display (no 0.30000000000000004).
- Put the result in an aria-live="polite" element.
- Animation: requestAnimationFrame, paused when prefers-reduced-motion is set; offer a play/pause button.
- No hidden tabs or carousels: everything streams in visible.
Example:
<h2 class="sr-only">Growth of $1,000 at 7% a year</h2>
<div style="display: flex; align-items: center; gap: 12px; padding: 1rem 0;"><label for="years">Years</label><input type="range" id="years" min="1" max="40" value="20" style="flex: 1;"><span id="years-out">20</span></div>
<p aria-live="polite" id="result" style="font-size: 24px; font-weight: 500; margin: 0;">$3,870</p>
<script>const s = document.getElementById('years'); s.addEventListener('input', () => { const y = Number(s.value); document.getElementById('years-out').textContent = y; document.getElementById('result').textContent = '$' + Math.round(1000 * 1.07 ** y).toLocaleString('en-US'); });</script>
`,
  chart: `## Charts (Chart.js) and maps (D3)
- Wrap the canvas in <div style="position: relative; height: 300px;"> and set the height there, never on the canvas. Options: responsive: true, maintainAspectRatio: false.
- Canvas takes hex colors: read tokens with getComputedStyle for text, grid lines (--border) and ticks (--text-secondary).
- Turn the built-in legend off and build one in HTML above the chart. One y-axis per chart.
- Don't tell series apart by color alone: add a dash pattern, point style or a direct label.
- Maps: D3 with the bundled topology files (see Libraries), topojson.feature(...) and d3.geoAlbersUsa / d3.geoEqualEarth fitted with projection.fitSize([width, height], features). Never draw shapes by hand.
Example:
<div style="position: relative; height: 300px;"><canvas id="revenue" role="img" aria-label="Quarterly revenue in millions: Q1 12, Q2 19, Q3 8, Q4 15"></canvas></div>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js"></script>
<script>const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
new Chart(document.getElementById('revenue'), { type: 'bar', data: { labels: ['Q1','Q2','Q3','Q4'], datasets: [{ label: 'Revenue ($M)', data: [12,19,8,15], backgroundColor: css('--text-accent') }] },
options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { color: css('--text-secondary') }, grid: { display: false } }, y: { ticks: { color: css('--text-secondary') }, grid: { color: css('--border') } } } } });</script>
`,
  data_viz: `## Choosing a chart
- Change over time: line (bars for few, discrete periods). Parts of a whole: stacked bar, or a single 100% bar; a pie only for 2-4 parts. Ranking: horizontal bars, sorted. Distribution: histogram or box plot. Relationship: scatter. Many small series: small multiples, not one tangled chart.
- Start bar axes at zero. Label units in the axis title or the numbers. Round to what matters.
- Palette: one hue for one series; for categories use these in order: #3b82c4, #d9822b, #3a9e74, #c4508a, #7c6fd0, #a08a2a, #4aa3b5, #c45a4a. Sequential: one hue from light to dark. Diverging: two hues around a neutral middle.
- Highlight what matters in color and leave the rest gray (--text-muted).
- Put labels on the data when there are few points; a tooltip is for detail, not for reading the chart.
`,
  art: `## Illustration and patterns (SVG)
- viewBox 0 0 {VIEW} H, flat shapes, few colors from one ramp plus a neutral; strokes 0.5-1.5.
- Build patterns with a <pattern> or a loop in a script that writes elements; keep under about 2000 elements.
- Animate with CSS or SMIL sparingly, and stop it under prefers-reduced-motion.
- Colors must work in dark and light: use the c-{ramp} classes or the theme variables.
`,
};

const describe = list => list.join(', ');

export default function visualize(pi) {
  pi.registerTool({
    name: 'visualize_read_me',
    label: 'Read widget guide',
    description: 'Returns the guidance for drawing widgets with show_widget in Texture: the fragment rules, theme variables, ' +
      'bundled libraries and examples. Renders nothing. Call it once per conversation before the first show_widget, with every module that fits.',
    promptSnippet: 'Read the guidance for show_widget (modules: ' + describe(Object.keys(modules)) + ')',
    parameters: {
      type: 'object',
      properties: {
        modules: { type: 'array', items: { type: 'string', enum: Object.keys(modules) }, description: 'Which guides to include: ' + describe(Object.keys(modules)) },
        platform: { type: 'string', enum: ['desktop', 'mobile', 'unknown'], description: 'Size for a phone (about 380px wide) or a desktop chat (about 680px). Default: unknown, sized as desktop.' },
      },
    },
    async execute(_id, params) {
      const mobile = params?.platform === 'mobile';
      const width = mobile ? '380px' : '680px', view = mobile ? '380' : '680';
      const chosen = (params?.modules ?? []).filter(name => modules[name]);
      const text = [core, ...chosen.map(name => modules[name])].join('\n').replaceAll('{WIDTH}', width).replaceAll('{VIEW}', view);
      return { content: [{ type: 'text', text }], details: { modules: chosen, platform: params?.platform ?? 'unknown' } };
    },
  });

  pi.registerTool({
    name: 'show_widget',
    label: 'Show widget',
    description: 'Shows an SVG or HTML fragment inline in the chat, in a sandboxed frame that follows the app theme: diagrams, ' +
      'charts, cards, mockups, calculators and interactive explainers. Starting with <svg makes it an SVG widget, anything else HTML. ' +
      'Call visualize_read_me first.',
    promptSnippet: 'Show an inline SVG or HTML widget (diagram, chart, interactive explainer) in the chat',
    promptGuidelines: [
      'Use show_widget when a diagram, chart or small interactive tool explains something better than text; call visualize_read_me before the first show_widget in a conversation.',
      'For a plain answer, code to keep, or a file the user asked for, write text or files instead of show_widget.',
    ],
    parameters: {
      type: 'object',
      required: ['title', 'widget_code'],
      properties: {
        title: { type: 'string', description: 'A specific snake_case name for this widget, such as q4_revenue_by_product_line; also the file name when saved.' },
        widget_code: { type: 'string', description: 'The SVG or HTML fragment: no DOCTYPE, <html>, <head> or <body>.' },
      },
    },
    async execute(_id, params) {
      const code = typeof params?.widget_code === 'string' ? params.widget_code : '';
      if (!code.trim()) throw Error('widget_code is empty.');
      if (code.length > 2_500_000) throw Error('widget_code is over 2.5 MB; embed less data.');
      const kind = /^\s*<svg[\s>]/i.test(code) ? 'SVG' : 'HTML';
      return { content: [{ type: 'text', text: kind + ' widget "' + (params.title || 'widget') + '" is shown to the user.' }], details: { kind } };
    },
  });
}
