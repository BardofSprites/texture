// Pi on this computer, for the desktop app: whether it is there, and installing it with Pi's own installer
// (https://pi.dev/install.sh, or install.ps1 on Windows), as its website has you do in a terminal. That makes an
// install `pi update` looks after, in Pi's folder. It needs Node.js, which it only sets up from a terminal, so when
// yours is missing or too old this does it, the same way: Node's own build, in the folder where Pi's installer puts
// one and its `pi` looks for it. Your PATH and any Node.js you have stay as they are.
const { execFile, spawn } = require('node:child_process');
const { homedir, tmpdir } = require('node:os');
const { delimiter, join } = require('node:path');
const { createHash } = require('node:crypto');
const { access, constants, mkdir, mkdtemp, open, rename, rm, stat, symlink, writeFile } = require('node:fs/promises');

const windows = process.platform === 'win32';
const oldestNode = [22, 19]; // what Pi's package asks for
// Both set by tools/piinstall-test.cjs. The Node.js is the one Pi's installer picks.
const site = process.env.TEXTURE_PI_SITE || 'https://pi.dev';
const nodeSite = process.env.TEXTURE_NODE_SITE || 'https://nodejs.org/dist/latest-v22.x';
const nodeHome = () => windows ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'pi-node')
  : join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'pi-node');
const programs = dir => windows ? dir : join(dir, 'bin'); // where a Node.js folder has node and npm

// PATH as a new terminal would have it: what was installed since the app started is on it, and so is what the app's
// own PATH lacks when it was opened from a menu (~/bin, nvm, Homebrew).
function terminalPath() {
  const [command, args] = windows
    ? ['powershell.exe', ['-NoProfile', '-Command', "'__PATH__' + [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"]]
    : [process.env.SHELL || '/bin/sh', ['-ilc', 'printf "\\n__PATH__%s" "$PATH"']];
  return new Promise(resolve => execFile(command, args, { timeout: 5000, encoding: 'utf8', windowsHide: true },
    (_error, stdout) => resolve(/__PATH__(.*)$/.exec((stdout ?? '').trimEnd())?.[1]?.trim() ?? '')));
}
async function refreshPath(ask = true) {
  const found = ask ? await terminalPath() : '';
  // Pi's installer leaves your shell's settings alone, so its folder may not be on PATH. Last, so a pi you have wins.
  const own = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'bin');
  process.env.PATH = [...new Set([...found.split(delimiter), ...(process.env.PATH ?? '').split(delimiter), own])].filter(Boolean).join(delimiter);
}

async function onPath(name) {
  const endings = windows ? ['.cmd', '.exe', '.bat'] : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) for (const ending of endings) {
    const path = join(dir, name + ending);
    if (await access(path, windows ? constants.F_OK : constants.X_OK).then(() => stat(path)).then(s => s.isFile(), () => false)) return path;
  }
  return null;
}
const run = (command, args, options) => new Promise((resolve, reject) => execFile(command, args, { timeout: 30_000, encoding: 'utf8', windowsHide: true, shell: windows, ...options },
  (error, stdout, stderr) => error ? reject(Error((stderr || stdout || error.message).trim())) : resolve(stdout.trim())));

// Whether this node is there, runs, and is new enough for Pi.
async function willDo(node) {
  const [major, minor] = (await run(node, ['--version'], { shell: false }).catch(() => '')).replace(/^v/, '').split('.').map(Number);
  return major > oldestNode[0] || (major === oldestNode[0] && minor >= oldestNode[1]);
}
// { found, node }: whether Pi is here, and a Node.js it can run on.
async function status() {
  await refreshPath();
  if (process.env.TEXTURE_PI || await onPath('pi')) return { found: true, node: true };
  const node = await onPath('node');
  return { found: false, node: !!(node && await onPath('npm') && await willDo(node)) || await willDo(ownNode(join(nodeHome(), 'current'))) };
}
const ownNode = dir => join(programs(dir), windows ? 'node.exe' : 'node');

// Downloads Node.js and checks it against the checksum its site gives. onStep as for install.
async function installNode(onStep) {
  const lost = error => Error('Could not download Node.js.\nfetch failed: ' + (error.cause?.code ?? error.message));
  const get = async (name, signal) => {
    const answer = await fetch(nodeSite + '/' + name, { signal }).catch(error => { throw lost(error); });
    if (!answer.ok) throw Error('Could not download Node.js.\n' + nodeSite + '/' + name + ' answered ' + answer.status);
    return answer;
  };
  const sums = await (await get('SHASUMS256.txt', AbortSignal.timeout(30_000))).text().catch(error => { throw lost(error); });
  const ending = '-' + (windows ? 'win' : process.platform) + '-' + process.arch + (windows ? '.zip' : '.tar.gz');
  const [, sum, file] = sums.split('\n').map(line => /^([0-9a-f]{64})\s+(node-v[\w.-]+)$/.exec(line.trim())).find(match => match?.[2].endsWith(ending)) ?? [];
  const yourself = 'Install Node.js ' + oldestNode.join('.') + ' or newer yourself, from nodejs.org or your system’s packages, then try again.';
  if (!file) throw Error('There is no Node.js to download for this computer. ' + yourself);
  const home = nodeHome();
  await mkdir(home, { recursive: true });
  const dir = await mkdtemp(join(home, 'new-')); // beside where it ends up, so it can be moved there
  try {
    const hash = createHash('sha256'), archive = join(dir, file), out = await open(archive, 'w');
    try {
      // As long as it keeps coming it may take its time.
      const stop = new AbortController();
      let quiet = setTimeout(() => stop.abort(Error('timed out')), 30_000);
      try {
        const answer = await get(file, stop.signal), total = Number(answer.headers.get('content-length')), reader = answer.body.getReader();
        const mb = bytes => Math.round(bytes / 1e6);
        for (let done = 0, said = -1; ;) {
          const { value, done: end } = await reader.read().catch(error => { throw lost(error); });
          if (end) break;
          clearTimeout(quiet); quiet = setTimeout(() => stop.abort(Error('timed out')), 30_000);
          hash.update(value);
          await out.writeFile(value);
          done += value.length;
          if (total && mb(done) !== said) onStep('node', said = mb(done), Math.max(1, mb(total)));
        }
      } finally { clearTimeout(quiet); }
    } finally { await out.close(); }
    if (hash.digest('hex') !== sum) throw Error('The Node.js download is damaged. Try again.');
    onStep('node');
    // Windows' own tar reads zip files; one from Git on PATH would not.
    await run(windows ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar', ['-xf', archive, '-C', dir], { shell: false, timeout: 10 * 60_000 })
      .catch(error => { throw Error('Could not unpack Node.js.\n' + error.message); });
    const name = file.slice(0, -ending.length) + ending.replace(/\.(zip|tar\.gz)$/, ''), unpacked = join(dir, name);
    if (!await willDo(ownNode(unpacked))) throw Error('The Node.js from nodejs.org does not run on this computer. ' + yourself);
    // As Pi's installer leaves it: `current` is the folder itself on Windows, else a link to it.
    const current = join(home, 'current'), place = windows ? current : join(home, name);
    await rm(current, { recursive: true, force: true });
    await rm(place, { recursive: true, force: true });
    await rename(unpacked, place);
    if (!windows) await symlink(place, current);
  } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

// Installs Pi, and Node.js for it if need be. onStep(id, done, total): the step it has come to, for the install screen
// (welcome.js), and how many megabytes of its download it has.
let installing;
function install(onStep) { return installing ??= installOnce(onStep).finally(() => { installing = undefined; }); }
async function installOnce(onStep) {
  onStep('node');
  const now = await status();
  if (now.found) return;
  if (!now.node) await installNode(onStep);
  onStep('pi');
  const name = windows ? 'install.ps1' : 'install.sh';
  const answer = await fetch(site + '/' + name, { signal: AbortSignal.timeout(30_000) })
    .catch(error => { throw Error('Could not download Pi’s installer.\nfetch failed: ' + (error.cause?.code ?? error.message)); });
  if (!answer.ok) throw Error('Could not download Pi’s installer.\n' + site + '/' + name + ' answered ' + answer.status);
  const script = await answer.text();
  // A sign-in page of the network you are on, say, is not a script to run.
  if (!script.includes('@earendil-works/pi-coding-agent') || /^\s*<(?:!doctype|html)/i.test(script)) throw Error('Could not download Pi’s installer.\n' + site + '/' + name + ' is not the installer.');
  // The Node.js set up here goes first only for the installer: `pi` finds it by itself.
  const own = join(nodeHome(), 'current');
  const PATH = (await willDo(ownNode(own)) ? programs(own) + delimiter : '') + process.env.PATH;
  const dir = await mkdtemp(join(tmpdir(), 'texture-pi-'));
  try {
    await writeFile(join(dir, name), script);
    await new Promise((resolve, reject) => {
      // No terminal and no input (detached: away from the one the app was started from, if any), so it asks nothing.
      const [command, args] = windows ? ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dir, name)]] : ['sh', [join(dir, name)]];
      const proc = spawn(command, args, { cwd: homedir(), detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH, NO_COLOR: '1', TERM: 'dumb' } });
      const late = setTimeout(() => { try { windows ? proc.kill() : process.kill(-proc.pid); } catch {} }, 20 * 60_000);
      let output = '';
      for (const stream of [proc.stdout, proc.stderr]) stream.setEncoding('utf8').on('data', text => { output = (output + text).slice(-20_000); });
      proc.on('error', error => { clearTimeout(late); reject(error); });
      proc.on('close', code => {
        clearTimeout(late);
        if (code === 0) return resolve();
        const log = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n').filter(line => line.trim()).slice(-25).join('\n');
        reject(Error((/curl is not available/.test(log) ? 'Pi’s installer needs curl. Install it, then try again.' : 'Pi’s installer stopped.') + '\n' + log));
      });
    });
  } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
  onStep('start');
  await refreshPath();
  const pi = await onPath('pi');
  if (!pi) throw Error('The installer finished, but Pi is not where Texture looks for it.');
  await run(windows ? '"' + pi + '"' : pi, ['--version']).catch(error => { throw Error('Pi was installed, but did not start.\n' + error.message); });
}

module.exports = { status, install, refreshPath };
