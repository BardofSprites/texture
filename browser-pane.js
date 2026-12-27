// Built-in Browser plugin beside the chat (desktop only): draws its bar and reserves space for the WebContentsView
// managed in main (browser.cjs). Registered through the same public plugin API as third-party plugins (no window globals).
if (pi.browserOpen && typeof plugins !== 'undefined') plugins.registerPlugin({
  id: 'browser',
  name: 'Browser',
  version: '1.0.0',
  description: 'Open web pages beside the chat',
  sandbox: false,
}, scoped => {
  'use strict';

  const lucideIcon = name => {
    const icon = window.lucide?.icons?.[name];
    return icon && window.lucide?.createElement
      ? window.lucide.createElement(icon, { 'aria-hidden': 'true' })
      : document.createElement('span');
  };

  function iconButton(cls, iconName, label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'file-action browser-' + cls;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.append(lucideIcon(iconName));
    return btn;
  }

  const el = document.createElement('aside');
  el.className = 'file-viewer browser-pane';
  el.id = 'browser-pane';
  el.hidden = true;
  el.setAttribute('aria-label', 'Browser');

  const bar = document.createElement('div');
  bar.className = 'file-viewer-bar';
  const closeBtn = iconButton('close', 'X', 'Close');
  const backBtn = iconButton('back', 'ArrowLeft', 'Back');
  const forwardBtn = iconButton('forward', 'ArrowRight', 'Forward');
  const reloadBtn = iconButton('reload', 'RotateCw', 'Reload');
  const form = document.createElement('form');
  form.className = 'browser-address';
  const address = document.createElement('input');
  address.type = 'text';
  address.placeholder = 'localhost:3000';
  address.setAttribute('aria-label', 'Address');
  address.autocomplete = 'off';
  address.setAttribute('autocapitalize', 'off');
  address.spellcheck = false;
  form.append(address);
  const externalBtn = iconButton('external', 'ExternalLink', 'Open in your browser');
  bar.append(closeBtn, backBtn, forwardBtn, reloadBtn, form, externalBtn);

  const problem = document.createElement('p');
  problem.className = 'browser-problem';
  problem.setAttribute('role', 'status');
  problem.hidden = true;

  const page = document.createElement('div');
  page.className = 'browser-page';

  el.append(bar, problem, page);
  document.body.append(el);

  const controls = $('window-controls');
  const side = sidePane(el, { key: 'browserWidth', label: 'Browser width' });
  const toggle = $('browser-toggle');
  const bufferId = 'browser:pane';

  let open = false, now = {}, placed = null, timer = null;
  let openingFromState = false, closingFromState = false, reloadIcon = 'RotateCw';

  const say = text => { problem.textContent = text ?? ''; problem.hidden = !text; };
  const go = where => pi.browserGo(where).catch(err => say(cleanError(err)));

  // Whether something of Texture's lies over the page's space: a menu, a window, the sidebar.
  function covered(r) {
    for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) {
      const top = document.elementFromPoint(r.x + 8 + (r.width - 16) * i / 8, r.y + 2 + (r.height - 4) * j / 8);
      if (top !== page) return true;
    }
    return false;
  }

  function place() {
    const r = page.getBoundingClientRect();
    const rect = open && !el.hidden && now.url && r.width > 8 && r.height > 8 && !covered(r)
      ? { x: r.x, y: r.y, width: r.width, height: r.height }
      : null;
    const text = JSON.stringify(rect);
    if (text === placed) return;
    placed = text;
    pi.browserPlace(rect).catch(() => { placed = null; });
  }

  function fit() {
    const branchesPane = $('branches-pane');
    const show = open && fileViewer.el.hidden && branchesPane?.hidden !== false;
    if (show === el.hidden) {
      el.hidden = !show;
      side.show(show);
      if (show) bar.append(controls); // the window's own buttons stay in its corner
      else if (fileViewer.el.hidden && branchesPane?.hidden !== false) document.querySelector('.main .bar').append(controls);
    }
    if (toggle) toggle.setAttribute('aria-pressed', String(open));
    clearInterval(timer);
    if (open) timer = setInterval(place, 100);
    place();
  }

  function setOpen(value) {
    if (open !== value) {
      open = value;
      if (!open) { now = {}; address.value = ''; say(); }
    }
    fit();
  }

  function closePane() {
    setOpen(false);
    pi.browserClose().catch(() => {});
  }

  function requestClose() {
    if (plugins.getBuffer(bufferId)?.open) plugins.closeBuffer(bufferId);
    else closePane();
  }

  function draw(state) {
    if (!state) return;
    if (!state.open) {
      closingFromState = true;
      setOpen(false);
      if (plugins.getBuffer(bufferId)?.open) plugins.closeBuffer(bufferId);
      closingFromState = false;
      return;
    }
    if (state.url !== now.url || state.loading) say();
    now = state;
    if (state.problem) say(state.problem);
    if (state.url && document.activeElement !== address) address.value = state.url;
    backBtn.disabled = !state.back;
    forwardBtn.disabled = !state.forward;
    externalBtn.disabled = !state.url;
    const label = state.loading ? 'Stop' : 'Reload';
    const nextIcon = state.loading ? 'X' : 'RotateCw';
    if (reloadBtn.title !== label || reloadIcon !== nextIcon) {
      reloadIcon = nextIcon;
      reloadBtn.title = label;
      reloadBtn.setAttribute('aria-label', label);
      reloadBtn.replaceChildren(lucideIcon(nextIcon));
    }
    reloadBtn.disabled = !state.url && !state.loading;
    setOpen(true);
    if (!plugins.getBuffer(bufferId)?.open) {
      openingFromState = true;
      try {
        plugins.openBuffer(bufferId, state.url ? { context: { type: 'url', url: state.url } } : undefined);
      } finally {
        openingFromState = false;
      }
    }
  }

  const onToggleClick = () => {
    if (open || plugins.getBuffer(bufferId)?.open) return requestClose();
    plugins.openBuffer(bufferId);
  };
  if (toggle) {
    toggle.hidden = false;
    toggle.addEventListener('click', onToggleClick);
  }
  closeBtn.onclick = requestClose;
  backBtn.onclick = () => go('back');
  forwardBtn.onclick = () => go('forward');
  reloadBtn.onclick = () => go(now.loading ? 'stop' : 'reload');
  externalBtn.onclick = () => pi.openExternal(now.url).catch(err => say(cleanError(err)));
  address.onfocus = () => address.select();
  address.onkeydown = event => {
    if (event.key === 'Escape') { event.stopPropagation(); address.value = now.url ?? ''; address.blur(); }
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (!address.value.trim()) return;
    say();
    address.blur();
    pi.browserOpen(address.value).catch(err => { if (problem.hidden) say(cleanError(err)); });
  };

  const fileObserver = new MutationObserver(fit);
  fileObserver.observe(fileViewer.el, { attributeFilter: ['hidden'] });
  const branchesEl = $('branches-pane');
  const branchesObserver = branchesEl ? new MutationObserver(fit) : null;
  if (branchesObserver) branchesObserver.observe(branchesEl, { attributeFilter: ['hidden'] });
  const resizeObserver = new ResizeObserver(place);
  resizeObserver.observe(page);

  scoped.on('browser:state', draw);

  scoped.registerBuffer({
    id: 'pane',
    title: 'Browser',
    description: 'Open a web page beside the chat',
    keywords: ['web', 'url', 'page', 'preview', 'localhost'],
    aliases: ['browser', 'web', 'browse'],
    source: 'texture',
    placement: 'side',
    selfMounted: true,
    accepts: ['url'],
    match: item => item?.type === 'url' && typeof item.url === 'string' && /^https?:\/\//i.test(item.url),
    priority: 0,
    mount: (_container, { context }) => {
      if (!openingFromState && !context?.url && !open) {
        setOpen(true);
        pi.browserOpen().then(() => { address.focus(); }).catch(err => error(cleanError(err)));
      }
      return () => {
        if (!closingFromState) closePane();
      };
    },
    getContext: () => (now.url ? { type: 'url', url: now.url } : null),
    onContext: item => {
      if (openingFromState) return;
      if (item?.type === 'url' && item.url) {
        setOpen(true);
        pi.browserOpen(item.url).catch(err => say(cleanError(err)));
      }
    },
    methods: {
      get_url: {
        description: 'Return the URL currently open in the browser pane',
        call: () => (now.url ? { url: now.url, loading: !!now.loading } : null),
      },
      navigate: {
        description: 'Navigate the browser pane to a URL',
        input: { url: 'string' },
        call: args => {
          setOpen(true);
          return pi.browserOpen(args?.url ?? '');
        },
      },
      reload: {
        description: 'Reload the current page',
        call: () => go('reload'),
      },
      close: {
        description: 'Close the browser pane',
        call: () => requestClose(),
      },
    },
  });

  scoped.registerAction({
    id: 'open',
    title: 'Open URL in Browser',
    description: 'Open a web address in the side browser pane',
    keywords: ['browse', 'url', 'website', 'open', 'localhost'],
    aliases: ['browse-url'],
    source: 'texture',
    accepts: ['url', 'text'],
    run: item => {
      const url = item?.type === 'url' ? item.url : item?.type === 'text' ? item.text : '';
      return plugins.openBuffer(bufferId, url ? { context: { type: 'url', url } } : undefined);
    },
  });

  // Dispose DOM, observers, and toolbar hook cleanly if the browser plugin is unloaded.
  return () => {
    clearInterval(timer);
    fileObserver.disconnect();
    branchesObserver?.disconnect();
    resizeObserver.disconnect();
    if (toggle) {
      toggle.removeEventListener('click', onToggleClick);
      toggle.hidden = true;
      toggle.setAttribute('aria-pressed', 'false');
    }
    if (el.contains(controls)) document.querySelector('.main .bar')?.append(controls);
    el.remove();
  };
});
