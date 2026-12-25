// Tests piinstall.cjs (finding and installing Pi for the desktop app) in a throwaway home, with stand-ins for
// Pi's installer and Node.js: npm run test:piinstall. Not on Windows, whose installer is a different one.
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const home = mkdtempSync(join(tmpdir(), 'texture-piinstall-'));
const bin = join(home, 'bin');
mkdirSync(bin);
const program = (name, text) => { writeFileSync(join(bin, name), '#!/bin/sh\n' + text + '\n'); chmodSync(join(bin, name), 0o755); };
for (const name of ['TEXTURE_PI', 'PI_CODING_AGENT_DIR', 'XDG_DATA_HOME']) delete process.env[name];
Object.assign(process.env, { HOME: home, SHELL: join(bin, 'shell'), PATH: bin });
program('shell', 'printf "\\n__PATH__%s" "$PATH"'); // stands in for your login shell
// The commands the stand-ins need, by their own paths: PATH has only bin, so a real Pi or Node here isn't found.
for (const name of ['sh', 'mkdir', 'chmod']) program(name, 'exec /bin/' + name + ' "$@"');
program('tar', 'PATH=/usr/bin:/bin exec tar "$@"'); // which needs gzip

const works = `# @earendil-works/pi-coding-agent
if ( : <>/dev/tty ) 2>/dev/null; then echo "has a terminal"; exit 1; fi
node --version > "$HOME/used-node"
mkdir -p "$HOME/.pi/agent/bin"
printf '#!/bin/sh\\necho 1.0.0\\n' > "$HOME/.pi/agent/bin/pi"
chmod 755 "$HOME/.pi/agent/bin/pi"`;
let answer = works;
const server = createServer((request, response) => {
  const file = nodeFiles[request.url.slice('/node/'.length)];
  if (!request.url.startsWith('/node/')) response.end(answer);
  else if (file) response.end(file);
  else { response.statusCode = 404; response.end(); }
});
// A Node.js download whose node says it is this version.
const nodeFiles = {};
function offerNode(version) {
  const name = 'node-v' + version + '-' + process.platform + '-' + process.arch, dir = join(home, 'site');
  mkdirSync(join(dir, name, 'bin'), { recursive: true });
  writeFileSync(join(dir, name, 'bin', 'node'), '#!/bin/sh\necho v' + version + '\n', { mode: 0o755 });
  execFileSync('/bin/sh', ['-c', 'PATH=/usr/bin:/bin tar -czf "$1.tar.gz" -C "$2" "$3"', 'sh', join(dir, name), dir, name]);
  const file = nodeFiles[name + '.tar.gz'] = readFileSync(join(dir, name + '.tar.gz'));
  nodeFiles['SHASUMS256.txt'] = createHash('sha256').update(file).digest('hex') + '  ' + name + '.tar.gz\n';
}
const nodeHome = join(home, '.local', 'share', 'pi-node');

const check = (ok, what) => { if (!ok) throw Error('Failed: ' + what); console.log('ok  ' + what); };
const failure = promise => promise.then(() => '', error => error.message);
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.TEXTURE_PI_SITE = 'http://127.0.0.1:' + server.address().port;
  process.env.TEXTURE_NODE_SITE = process.env.TEXTURE_PI_SITE + '/node';
  const { status, install } = require('../piinstall.cjs');
  const none = () => {};
  check(JSON.stringify(await status()) === '{"found":false,"node":false}', 'finds neither Pi nor Node.js');
  program('npm', 'echo 11'); program('node', 'echo v20.11.1');
  check(!(await status()).node, 'sees that a Node.js is too old');
  check(/^Could not download Node\.js\./.test(await failure(install(none))), 'says when Node.js can’t be downloaded');
  nodeFiles['SHASUMS256.txt'] = '0'.repeat(64) + '  node-v22.24.0-other-cpu.tar.gz\n';
  check(/no Node\.js to download for this computer/.test(await failure(install(none))), 'says when there is none for this computer');
  offerNode('22.24.0');
  const sums = nodeFiles['SHASUMS256.txt'];
  nodeFiles['SHASUMS256.txt'] = sums.replace(/^.{64}/, '0'.repeat(64));
  check(/damaged/.test(await failure(install(none))), 'refuses a Node.js with the wrong checksum');
  check(!readdirSync(nodeHome).length, 'leaves nothing of it behind');
  nodeFiles['SHASUMS256.txt'] = sums;
  answer = '<!doctype html><title>Sign in to this network</title> @earendil-works/pi-coding-agent';
  check(/is not the installer/.test(await failure(install(none))), 'does not run a page that is not the installer');
  answer = '# @earendil-works/pi-coding-agent\necho "npm error ENOSPC" >&2; exit 1';
  check(/^Pi’s installer stopped\.\n[^]*ENOSPC/.test(await failure(install(none))), 'reports what a failed installer said');
  check(!(await status()).found, 'still has no Pi after that');
  answer = works;
  const steps = [];
  await Promise.all([install(step => steps.push(step)), install(none)]);
  check(steps.join() === 'node,pi,start', 'installs once, step by step, without a terminal');
  check(readFileSync(join(home, 'used-node'), 'utf8') === 'v22.24.0\n', 'gives the installer the Node.js it downloaded, not the old one');
  check(readdirSync(nodeHome).sort().join() === 'current,node-v22.24.0-' + process.platform + '-' + process.arch, 'leaves it where Pi’s installer would');
  check((await status()).found, 'finds the installed Pi, though the shell has it nowhere on PATH');
  rmSync(join(home, '.pi'), { recursive: true }); rmSync(nodeHome, { recursive: true });
  program('node', 'echo v22.19.0');
  check((await status()).node, 'accepts the oldest Node.js Pi runs on');
  await install(none);
  check(!existsSync(nodeHome), 'then downloads none');
  console.log('Pi install test passed');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { server.close(); rmSync(home, { recursive: true, force: true }); });
