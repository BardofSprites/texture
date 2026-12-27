// The browser beside the chat (desktop only): its bar, and the space its page takes. The page itself is a view of its own
// that main draws over this one (browser.cjs), so it steps aside while a menu or a window is on top of it.
// It opens with the button at the top, and by itself when Pi uses it. An open file, or the chat's branches, take its place until you close them.
if (pi.browserOpen) (() => {
  const icon = { back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>', forward: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>', reload: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>', stop: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>' };
  const button = (name, label) => '<button type="button" class="file-action browser-' + name + '" title="' + label + '" aria-label="' + label + '">' + (icon[name] ? svgIcon(icon[name]) : '') + '</button>';
  const el = document.createElement('aside');
  el.className = 'file-viewer browser-pane'; el.id = 'browser-pane'; el.hidden = true;
  el.setAttribute('aria-label', 'Browser');
  el.innerHTML = '<div class="file-viewer-bar">' + button('close', 'Close') + button('back', 'Back') + button('forward', 'Forward') + button('reload', 'Reload') +
    '<form class="browser-address"><input type="text" placeholder="localhost:3000" aria-label="Address" autocomplete="off" autocapitalize="off" spellcheck="false"></form>' +
    '<button type="button" class="file-action browser-external" title="Open in your browser" aria-label="Open in your browser">' + fileIcons.open + '</button></div>' +
    '<p class="browser-problem" role="status" hidden></p><div class="browser-page"></div>';
  document.body.append(el);
  const part = name => el.querySelector('.browser-' + name), address = el.querySelector('input'), page = part('page'), controls = $('window-controls');
  part('close').innerHTML = svgIcon(icon.stop);
  const side = sidePane(el, { key: 'browserWidth', label: 'Browser width' }), toggle = $('browser-toggle');
  let open = false, now = {}, placed = null, timer;
  const say = text => { part('problem').textContent = text ?? ''; part('problem').hidden = !text; };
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
    const rect = open && !el.hidden && now.url && r.width > 8 && r.height > 8 && !covered(r) ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
    const text = JSON.stringify(rect);
    if (text === placed) return;
    placed = text;
    pi.browserPlace(rect).catch(() => { placed = null; });
  }
  function fit() {
    const show = open && fileViewer.el.hidden && $('branches-pane')?.hidden !== false;
    if (show === el.hidden) {
      el.hidden = !show;
      side.show(show);
      if (show) el.querySelector('.file-viewer-bar').append(controls); // the window's own buttons stay in its corner
      else if (fileViewer.el.hidden) document.querySelector('.main .bar').append(controls);
    }
    toggle.setAttribute('aria-pressed', String(open));
    clearInterval(timer);
    if (open) timer = setInterval(place, 100);
    place();
  }
  function setOpen(value) { if (open !== value) { open = value; if (!open) { now = {}; address.value = ''; say(); } } fit(); }
  function draw(state) {
    if (!state.open) return setOpen(false);
    if (state.url !== now.url || state.loading) say();
    now = state;
    if (state.problem) say(state.problem);
    if (state.url && document.activeElement !== address) address.value = state.url;
    part('back').disabled = !state.back; part('forward').disabled = !state.forward; part('external').disabled = !state.url;
    const label = state.loading ? 'Stop' : 'Reload', reload = part('reload');
    if (reload.title !== label) { reload.title = label; reload.setAttribute('aria-label', label); reload.innerHTML = svgIcon(state.loading ? icon.stop : icon.reload); }
    reload.disabled = !state.url && !state.loading;
    setOpen(true);
  }
  const close = () => { setOpen(false); pi.browserClose().catch(() => {}); };
  toggle.hidden = false;
  toggle.onclick = () => {
    if (open) return close();
    pi.browserOpen().then(() => { address.focus(); }).catch(err => error(cleanError(err)));
  };
  part('close').onclick = close;
  part('back').onclick = () => go('back');
  part('forward').onclick = () => go('forward');
  part('reload').onclick = () => go(now.loading ? 'stop' : 'reload');
  part('external').onclick = () => pi.openExternal(now.url).catch(err => say(cleanError(err)));
  address.onfocus = () => address.select();
  address.onkeydown = event => { if (event.key === 'Escape') { event.stopPropagation(); address.value = now.url ?? ''; address.blur(); } };
  el.querySelector('form').onsubmit = event => {
    event.preventDefault();
    if (!address.value.trim()) return;
    say(); address.blur();
    pi.browserOpen(address.value).catch(err => { if (part('problem').hidden) say(cleanError(err)); });
  };
  new MutationObserver(fit).observe(fileViewer.el, { attributeFilter: ['hidden'] });
  new ResizeObserver(place).observe(page);
  if (typeof plugins !== 'undefined') {
    plugins.registerBuffer({
      id: 'browser',
      title: 'Browser',
      description: 'Open a web page beside the chat',
      keywords: ['web', 'url', 'page', 'preview', 'localhost'],
      source: 'texture',
      placement: 'side',
      accepts: ['url'],
      match: item => item?.type === 'url' && typeof item.url === 'string' && /^https?:\/\//i.test(item.url),
      priority: 0,
      mount: (_container, { context }) => {
        if (!context?.url && !open) pi.browserOpen().then(() => { address.focus(); }).catch(err => error(cleanError(err)));
        return () => close();
      },
      getContext: () => (now.url ? { type: 'url', url: now.url } : null),
      onContext: item => {
        if (item?.type === 'url' && item.url) {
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
          call: args => pi.browserOpen(args?.url ?? ''),
        },
        reload: {
          description: 'Reload the current page',
          call: () => go('reload'),
        },
        close: {
          description: 'Close the browser pane',
          call: () => close(),
        },
      },
    });
  }
  window.browserPane = { draw, close, el, fit, getContext: () => (now.url ? { type: 'url', url: now.url } : null) };
})();
