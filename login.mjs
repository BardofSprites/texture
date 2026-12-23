// Signs in to model providers with Pi's own login flows (what /login does in Pi's terminal app), and signs out.
// Run as Node (ELECTRON_RUN_AS_NODE): login.mjs <pi package dir> providers | logout <provider> | login <provider> <oauth|api_key>
// providers and logout print one JSON result. login talks in JSON lines while it runs:
//   out: {event: {type: auth_url|device_code|info|progress, ...}}   what to show
//        {prompt: {id, type: text|secret|select|manual_code, message, placeholder?, options?}}   what to ask
//        {closed: id}   a prompt no longer needed (the browser finished the sign-in first)
//        {done: {providerId, type}} | {error: message}   the end
//   in:  {id, value} | {id, cancel: true}   an answer;  {abort: true}   stop signing in
// Pi saves the credential in its auth.json; nothing secret is printed.
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';

const [piDir, command, providerId, type] = process.argv.slice(2);
const { ModelRuntime, SettingsManager } = await import(pathToFileURL(join(piDir, 'dist', 'index.js')).href);
const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const fail = error => { send({ error: String(error?.message ?? error).slice(0, 2000) }); process.exit(1); };

try {
  const runtime = await ModelRuntime.create({ refreshOnCreate: false });
  if (command === 'providers') {
    const signedIn = new Map((await runtime.listCredentials()).map(c => [c.providerId, c.type]));
    const providers = runtime.getProviders()
      .map(p => ({ id: p.id, name: p.name ?? p.id, oauth: p.auth?.oauth?.name ?? null, apiKey: p.auth?.apiKey?.login ? p.auth.apiKey.name : null, signedIn: signedIn.get(p.id) ?? null }))
      .filter(p => p.oauth || p.apiKey || p.signedIn);
    send({ providers });
    process.exit(0);
  }
  if (command === 'logout') {
    await runtime.logout(providerId);
    send({ done: { providerId } });
    process.exit(0);
  }
  if (command !== 'login' || !['oauth', 'api_key'].includes(type) || !runtime.getProvider(providerId)) fail('Unknown login request');

  const controller = new AbortController();
  const waiting = new Map(); // prompt id → { resolve, reject }
  let next = 0;
  createInterface({ input: process.stdin }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.abort) return controller.abort();
    const prompt = waiting.get(message.id);
    if (!prompt) return;
    waiting.delete(message.id);
    if (message.cancel || typeof message.value !== 'string') prompt.reject(Error('Login cancelled'));
    else prompt.resolve(message.value);
  }).on('close', () => controller.abort()); // Texture went away
  const ask = prompt => new Promise((resolve, reject) => {
    const id = String(++next);
    if (prompt.signal?.aborted) return reject(Error('Login cancelled'));
    waiting.set(id, { resolve, reject });
    prompt.signal?.addEventListener('abort', () => {
      if (!waiting.delete(id)) return;
      send({ closed: id });
      reject(Error('Login cancelled'));
    }, { once: true });
    const { type: kind, message, placeholder, options } = prompt;
    send({ prompt: { id, type: kind, message, placeholder, options: options?.map(({ id, label, description }) => ({ id, label, description })) } });
  });
  controller.signal.addEventListener('abort', () => { for (const prompt of waiting.values()) prompt.reject(Error('Login cancelled')); waiting.clear(); });

  const settings = SettingsManager.create(homedir(), agentDir, { projectTrusted: false });
  const credential = await runtime.login(providerId, type, {
    signal: controller.signal,
    prompt: ask,
    notify: event => send({ event }),
  }, { getDeviceId: () => settings.getOrCreateDeviceId() });
  // Providers whose model list depends on the account (OpenRouter, Radius) fetch it now, so new chats list it.
  send({ event: { type: 'progress', message: 'Loading models…' } });
  await runtime.refresh({ allowNetwork: true, providers: [providerId], signal: AbortSignal.timeout(20_000) }).catch(() => {});
  send({ done: { providerId, type: credential?.type ?? type } });
  process.exit(0);
} catch (error) { fail(error); }
