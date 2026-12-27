// Minimal buffer, interop, and Rex-style routing host for Texture (Phase 2, Step 1).
// Zero build step and zero dependencies: runs identically in Electron, server.cjs, Android WebView, and Node tests.
// Built-in views and third-party plugins share the exact same public contract (no privileged backdoors).
(() => {
  'use strict';

  const DEFAULT_PLACEMENTS = new Set(['main', 'side', 'window', 'either']);

  function normalizeItem(item) {
    if (!item || typeof item !== 'object' || typeof item.type !== 'string' || !item.type) {
      throw Error('Resource item must be an object with a string "type".');
    }
    return item;
  }

  function extensionOf(path) {
    if (typeof path !== 'string') return '';
    const clean = path.split(/[?#]/)[0];
    const slash = clean.lastIndexOf('/');
    const base = slash === -1 ? clean : clean.slice(slash + 1);
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  }

  function create(options = {}) {
    const {
      onError = (err, context) => console.error('[plugins]', context, err),
      mountHost = null,      // optional: (bufferDef, { placement, context, host }) => { container, cleanup? }
      unmountHost = null,    // optional: (bufferDef, instance) => void
      fallbackOpen = null,   // optional: (item, opts) => result
      sendToChat = null,     // optional: (item) => result
    } = options;

    const buffers = new Map();       // id -> normalized buffer definition
    const openInstances = new Map(); // id -> { id, placement, context, cleanup, handle }
    const actions = new Map();       // id -> normalized action definition
    const listeners = new Map();     // event -> Set<fn>
    const openOverrides = new Map(); // resource type or lowercase extension -> bufferId
    const loadedPlugins = new Map(); // pluginId -> { meta, disposers: [] }
    const pickerUnsubscribers = [];

    const safe = (label, fn, fallback = undefined) => {
      try {
        return fn();
      } catch (err) {
        onError(err, label);
        return fallback;
      }
    };

    const safeAsync = async (label, fn, fallback = undefined) => {
      try {
        return await fn();
      } catch (err) {
        onError(err, label);
        return fallback;
      }
    };

    function emit(event, payload) {
      const set = listeners.get(event);
      if (!set || !set.size) return;
      for (const fn of [...set]) safe('event:' + event, () => fn(payload));
    }

    function on(event, fn) {
      if (typeof event !== 'string' || typeof fn !== 'function') {
        throw Error('on(event, fn) requires a string event and function listener.');
      }
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(fn);
      return () => {
        set.delete(fn);
        if (!set.size) listeners.delete(event);
      };
    }

    function registerBuffer(def) {
      if (!def || typeof def.id !== 'string' || !def.id.trim()) {
        throw Error('Buffer definition requires a non-empty string "id".');
      }
      if (typeof def.title !== 'string' || !def.title.trim()) {
        throw Error(`Buffer "${def.id}" requires a non-empty string "title".`);
      }
      const placement = DEFAULT_PLACEMENTS.has(def.placement) ? def.placement : 'main';
      const entry = {
        id: def.id,
        title: def.title,
        description: def.description ?? `Open ${def.title}`,
        keywords: Array.isArray(def.keywords) ? def.keywords : [],
        source: def.source ?? (def.id.includes(':') ? 'plugin' : 'texture'),
        placement,
        accepts: Array.isArray(def.accepts) ? [...def.accepts] : [],
        match: typeof def.match === 'function' ? def.match : null,
        priority: Number.isFinite(def.priority) ? def.priority : 0,
        mount: typeof def.mount === 'function' ? def.mount : null,
        getContext: typeof def.getContext === 'function' ? def.getContext : () => null,
        onContext: typeof def.onContext === 'function' ? def.onContext : null,
        methods: def.methods && typeof def.methods === 'object' ? { ...def.methods } : {},
      };
      buffers.set(entry.id, entry);
      emit('buffer:register', { id: entry.id, title: entry.title });
      return () => {
        if (openInstances.has(entry.id)) closeBuffer(entry.id);
        if (buffers.get(entry.id) === entry) {
          buffers.delete(entry.id);
          emit('buffer:unregister', { id: entry.id });
        }
      };
    }

    function resolvePlacement(def, requested) {
      if (requested && requested !== 'auto' && DEFAULT_PLACEMENTS.has(requested)) return requested;
      return def.placement === 'either' ? 'side' : def.placement;
    }

    function openBuffer(id, opts = {}) {
      const def = buffers.get(id);
      if (!def) throw Error(`Unknown buffer "${id}".`);
      const placement = resolvePlacement(def, opts.placement);
      const context = opts.context !== undefined ? opts.context : undefined;
      let instance = openInstances.get(id);

      if (!instance) {
        let handle = null;
        let container = null;
        let cleanup = null;
        if (mountHost) {
          handle = safe(`mountHost:${id}`, () => mountHost(def, { placement, context, host }));
          container = handle?.container ?? handle ?? null;
        }
        if (def.mount) {
          const ret = safe(`buffer.mount:${id}`, () => def.mount(container, { context, placement, host }));
          if (typeof ret === 'function') cleanup = ret;
        }
        instance = { id, placement, context: context ?? null, handle, cleanup };
        openInstances.set(id, instance);
      } else {
        instance.placement = placement;
        if (context !== undefined) instance.context = context;
      }

      if (context !== undefined && def.onContext) {
        safe(`buffer.onContext:${id}`, () => def.onContext(context, host));
      }

      emit('buffer:open', { id, placement, context: instance.context });
      return { id, placement, context: instance.context };
    }

    function closeBuffer(id) {
      const instance = openInstances.get(id);
      if (!instance) return false;
      const def = buffers.get(id);
      openInstances.delete(id);
      if (instance.cleanup) safe(`buffer.unmount:${id}`, () => instance.cleanup());
      if (unmountHost && def) safe(`unmountHost:${id}`, () => unmountHost(def, instance.handle));
      emit('buffer:close', { id });
      return true;
    }

    function getBuffer(id) {
      const def = buffers.get(id);
      if (!def) return null;
      const instance = openInstances.get(id);
      return {
        id: def.id,
        title: def.title,
        description: def.description,
        placement: instance?.placement ?? def.placement,
        open: !!instance,
        accepts: [...def.accepts],
        context: instance ? safe(`buffer.getContext:${id}`, () => def.getContext(), null) : null,
        methods: Object.entries(def.methods).map(([name, m]) => ({
          name,
          description: m?.description ?? '',
          input: m?.input ?? {},
        })),
      };
    }

    function listBuffers({ openOnly = false } = {}) {
      const ids = openOnly ? [...openInstances.keys()] : [...buffers.keys()];
      return ids.map(id => getBuffer(id)).filter(Boolean);
    }

    // Invokes a structured method advertised by a buffer (used by Pi RPC tools like call_buffer).
    async function callBuffer(id, method, args = {}) {
      const def = buffers.get(id);
      if (!def) throw Error(`Unknown buffer "${id}".`);
      const spec = def.methods[method];
      if (!spec || typeof spec.call !== 'function') {
        throw Error(`Buffer "${id}" does not expose method "${method}".`);
      }
      return await spec.call(args, host);
    }

    function setOpenOverride(key, bufferId) {
      const normalized = String(key ?? '').replace(/^\./, '').toLowerCase();
      if (!normalized) throw Error('Override key must be a non-empty type or extension.');
      openOverrides.set(normalized, bufferId);
    }

    function clearOpenOverride(key) {
      openOverrides.delete(String(key ?? '').replace(/^\./, '').toLowerCase());
    }

    // Returns all buffers matching a resource item, ordered by override then priority descending.
    function matchBuffers(item) {
      normalizeItem(item);
      const ext = item.type === 'file' ? extensionOf(item.path) : '';
      const overrideId = (ext && openOverrides.get(ext)) || openOverrides.get(item.type.toLowerCase()) || null;
      const matches = [];
      for (const def of buffers.values()) {
        if (!def.match) continue;
        const ok = safe(`buffer.match:${def.id}`, () => !!def.match(item), false);
        if (!ok) continue;
        matches.push({ def, overridden: def.id === overrideId });
      }
      matches.sort((a, b) => {
        if (a.overridden !== b.overridden) return a.overridden ? -1 : 1;
        return b.def.priority - a.def.priority || a.def.title.localeCompare(b.def.title);
      });
      return matches.map(m => m.def);
    }

    // Rex-style seamless routing: source buffers just call host.open(item) without knowing what viewers exist.
    function open(item, opts = {}) {
      normalizeItem(item);
      const target = opts.target ?? 'auto';
      const [winner] = matchBuffers(item);
      if (winner) {
        return openBuffer(winner.id, { placement: target === 'auto' ? undefined : target, context: item });
      }
      if (fallbackOpen) {
        return safe(`fallbackOpen:${item.type}`, () => fallbackOpen(item, { ...opts, target }), null);
      }
      return null;
    }

    function registerAction(def) {
      if (!def || typeof def.id !== 'string' || !def.id.trim()) {
        throw Error('Action definition requires a non-empty string "id".');
      }
      if (typeof def.title !== 'string' || !def.title.trim()) {
        throw Error(`Action "${def.id}" requires a non-empty string "title".`);
      }
      if (typeof def.run !== 'function') {
        throw Error(`Action "${def.id}" requires a "run" function.`);
      }
      const entry = {
        id: def.id,
        title: def.title,
        description: def.description ?? '',
        keywords: Array.isArray(def.keywords) ? def.keywords : [],
        source: def.source ?? (def.id.includes(':') ? 'plugin' : 'texture'),
        accepts: Array.isArray(def.accepts) ? [...def.accepts] : [],
        run: def.run,
      };
      actions.set(entry.id, entry);
      emit('action:register', { id: entry.id, title: entry.title });
      return () => {
        if (actions.get(entry.id) === entry) {
          actions.delete(entry.id);
          emit('action:unregister', { id: entry.id });
        }
      };
    }

    async function runAction(id, item) {
      const entry = actions.get(id);
      if (!entry) throw Error(`Unknown action "${id}".`);
      if (item !== undefined) normalizeItem(item);
      return await safeAsync(`action.run:${id}`, () => entry.run(item, host), null);
    }

    // Lists actions accepting a resource item/type, plus matching buffers when passed a full item.
    function actionsFor(itemOrType) {
      const isObj = itemOrType && typeof itemOrType === 'object';
      const type = isObj ? normalizeItem(itemOrType).type : String(itemOrType ?? '');
      const list = [];
      for (const entry of actions.values()) {
        if (!entry.accepts.length || entry.accepts.includes(type) || entry.accepts.includes('*')) {
          list.push({
            kind: 'action',
            id: entry.id,
            title: entry.title,
            description: entry.description,
            source: entry.source,
            run: item => runAction(entry.id, item ?? (isObj ? itemOrType : undefined)),
          });
        }
      }
      if (isObj) {
        for (const def of matchBuffers(itemOrType)) {
          list.push({
            kind: 'buffer',
            id: def.id,
            title: `Open with ${def.title}`,
            description: def.description,
            source: def.source,
            run: item => openBuffer(def.id, { context: item ?? itemOrType }),
          });
        }
      }
      return list;
    }

    function sendContext(item, targetId) {
      normalizeItem(item);
      if (targetId) {
        return openBuffer(targetId, { context: item });
      }
      if (sendToChat) {
        return safe(`sendToChat:${item.type}`, () => sendToChat(item), null);
      }
      emit('context:send', item);
      return null;
    }

    // Bridges buffers and actions directly into Phase 1's "/" fuzzy/semantic prompt picker.
    function attachPromptPicker(picker) {
      detachPromptPicker();
      if (!picker?.registerCommandSource) return () => {};
      pickerUnsubscribers.push(
        picker.registerCommandSource('plugins:buffers', () =>
          [...buffers.values()].map(b => ({
            name: b.id.replace(/:/g, '-'),
            description: b.description || `Open ${b.title}`,
            keywords: [b.title, 'open', 'buffer', ...b.keywords],
            source: b.source,
          }))
        ),
        picker.registerCommandSource('plugins:actions', () =>
          [...actions.values()].map(a => ({
            name: a.id.replace(/:/g, '-'),
            description: a.description || a.title,
            keywords: [a.title, ...a.keywords],
            source: a.source,
          }))
        ),
      );
      return detachPromptPicker;
    }

    function detachPromptPicker() {
      while (pickerUnsubscribers.length) pickerUnsubscribers.pop()();
    }

    function itemFromArgs(accepts, args) {
      if (!args) return undefined;
      if (accepts.length === 1) {
        const only = accepts[0];
        if (only === 'folder' || only === 'file') return { type: only, path: args };
        if (only === 'url') return { type: 'url', url: args };
      }
      return { type: 'text', text: args };
    }

    // Executes a "/" command registered by attachPromptPicker (returns true if handled).
    function runSlashCommand(name, args = '') {
      const slug = String(name ?? '').trim();
      if (!slug) return false;
      for (const b of buffers.values()) {
        if (b.id.replace(/:/g, '-') === slug) {
          const item = itemFromArgs(b.accepts, args);
          openBuffer(b.id, item ? { context: item } : undefined);
          return true;
        }
      }
      for (const a of actions.values()) {
        if (a.id.replace(/:/g, '-') === slug) {
          runAction(a.id, itemFromArgs(a.accepts, args));
          return true;
        }
      }
      return false;
    }

    // Creates a scoped host that tracks every registration made by a plugin so unloadPlugin() cleans up completely.
    function scopedHost(pluginId) {
      const record = loadedPlugins.get(pluginId);
      const track = dispose => { if (record && typeof dispose === 'function') record.disposers.push(dispose); return dispose; };
      return {
        ...host,
        registerBuffer: def => track(registerBuffer({
          ...def,
          id: def.id.includes(':') ? def.id : `${pluginId}:${def.id}`,
          source: def.source ?? 'plugin',
        })),
        registerAction: def => track(registerAction({
          ...def,
          id: def.id.includes(':') ? def.id : `${pluginId}:${def.id}`,
          source: def.source ?? 'plugin',
        })),
        on: (event, fn) => track(on(event, fn)),
      };
    }

    function unloadPlugin(pluginId) {
      const record = loadedPlugins.get(pluginId);
      if (!record) return false;
      loadedPlugins.delete(pluginId);
      while (record.disposers.length) {
        const dispose = record.disposers.pop();
        safe(`plugin.dispose:${pluginId}`, dispose);
      }
      emit('plugin:unload', { id: pluginId });
      return true;
    }

    function registerPlugin(meta, setupFn) {
      if (!meta || typeof meta.id !== 'string' || !meta.id.trim()) {
        throw Error('Plugin metadata requires a non-empty string "id".');
      }
      if (loadedPlugins.has(meta.id)) unloadPlugin(meta.id);
      const record = { meta: { ...meta }, disposers: [] };
      loadedPlugins.set(meta.id, record);
      const scoped = scopedHost(meta.id);
      if (typeof setupFn === 'function') {
        const cleanup = safe(`plugin.setup:${meta.id}`, () => setupFn(scoped));
        if (typeof cleanup === 'function') record.disposers.push(cleanup);
      }
      emit('plugin:load', { id: meta.id, name: meta.name ?? meta.id });
      return () => unloadPlugin(meta.id);
    }

    function listPlugins() {
      return [...loadedPlugins.values()].map(r => ({
        id: r.meta.id,
        name: r.meta.name ?? r.meta.id,
        version: r.meta.version ?? '0.0.0',
        description: r.meta.description ?? '',
        sandbox: r.meta.sandbox !== false,
      }));
    }

    // Compiles a manifest matcher rule (extensions / types) into a match(item) function for sandboxed plugins.
    function matcherFromManifest(spec) {
      const exts = Array.isArray(spec?.extensions) ? new Set(spec.extensions.map(e => String(e).replace(/^\./, '').toLowerCase())) : null;
      const types = Array.isArray(spec?.types) ? new Set(spec.types.map(t => String(t).toLowerCase())) : null;
      if (!exts?.size && !types?.size) return null;
      return item => {
        if (!item) return false;
        if (types?.size && !types.has(item.type?.toLowerCase())) return false;
        if (exts?.size) return item.type === 'file' && exts.has(extensionOf(item.path));
        return true;
      };
    }

    // Builds the isolated HTML document run inside <iframe sandbox="allow-scripts"> for sandbox: true plugins.
    function buildSandboxHTML(plugin, { bufferId = '', context = null, themeCss = '' } = {}) {
      const initJson = JSON.stringify({ pluginId: plugin.id, bufferId, context }).replace(/</g, '\\u003c');
      const safeCss = String(plugin.css ?? '').replace(/<\/style/gi, '<\\/style');
      const safeCode = String(plugin.code ?? '').replace(/<\/script/gi, '<\\/script');
      const bridge = `(() => {
  const init = ${initJson};
  const listeners = new Set();
  const send = (kind, payload) => parent.postMessage({ texturePlugin: init.pluginId, bufferId: init.bufferId, kind, payload }, '*');
  window.texturePlugin = {
    pluginId: init.pluginId,
    bufferId: init.bufferId,
    context: init.context,
    emit: (event, payload) => send('emit', { event, payload }),
    open: (item, opts) => send('open', { item, opts }),
    sendContext: (item, targetId) => send('sendContext', { item, targetId }),
    runAction: (id, item) => send('runAction', { id, item }),
    onContext: (fn) => { listeners.add(fn); if (init.context) fn(init.context); return () => listeners.delete(fn); },
  };
  addEventListener('message', (ev) => {
    const data = ev.data;
    if (!data || data.textureHost !== true) return;
    if (data.kind === 'context') {
      window.texturePlugin.context = data.payload;
      for (const fn of listeners) { try { fn(data.payload); } catch (e) { console.error(e); } }
    }
  });
  send('ready', {});
})();`;
      return `<!doctype html><html><head><meta charset="utf-8"><style>${themeCss}\nbody{margin:0;background:var(--paper,transparent);color:var(--text,inherit);font:13px/1.45 system-ui,sans-serif;}${safeCss}</style></head><body><div id="root"></div><script>${bridge}</script><script>${safeCode}</script></body></html>`;
    }

    const host = {
      registerBuffer,
      openBuffer,
      closeBuffer,
      getBuffer,
      listBuffers,
      callBuffer,
      matchBuffers,
      open,
      setOpenOverride,
      clearOpenOverride,
      registerAction,
      runAction,
      actionsFor,
      sendContext,
      on,
      emit,
      attachPromptPicker,
      detachPromptPicker,
      runSlashCommand,
      registerPlugin,
      unloadPlugin,
      listPlugins,
      matcherFromManifest,
      buildSandboxHTML,
    };

    return host;
  }

  const api = { create, extensionOf };
  if (typeof window !== 'undefined') window.TexturePlugins = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
