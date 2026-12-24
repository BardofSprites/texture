// Puts proot into the Android app, for running Pi on the phone (RuntimePlugin.java). Android 10+ only lets an app
// run programs that came inside it as native libraries, so proot and its helpers go in as lib*.so files: Android
// unpacks those into the one folder an app may run programs from. Everything else (Ubuntu, Node, Pi) is downloaded
// later by the app and started through proot, which loads those programs itself.
//
// These are Termux's builds (https://github.com/termux/proot, GPL-2.0; talloc LGPL-3.0; libandroid-shmem BSD-3).
// Termux drops old versions from its pool, so a pin here stops working when it moves on: update the versions and
// fingerprints from https://packages.termux.dev/apt/termux-main/dists/stable/main/binary-aarch64/Packages.
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

const TERMUX = 'https://packages.termux.dev/apt/termux-main/pool/main';
const packages = [
  { url: `${TERMUX}/p/proot/proot_5.1.107.105_aarch64.deb`, sha256: 'da329490a50b9708d3be17357013cb3cd1c20b84c1849b51d437cb19ea2b1439',
    files: { 'usr/bin/proot': 'libproot.so', 'usr/libexec/proot/loader': 'libprootloader.so' } },
  { url: `${TERMUX}/libt/libtalloc/libtalloc_2.6.0_aarch64.deb`, sha256: '9e1a28ccd53d96cf3f45ee51275f006f642cada4ee551dc38a1a96d4978d753d',
    files: { 'usr/lib/libtalloc.so.2.6.0': 'libtalloc.so' } },
  { url: `${TERMUX}/liba/libandroid-shmem/libandroid-shmem_0.7_aarch64.deb`, sha256: '0da3a24d558b93c92bcf8d611e0826a99ff96e396b148e6cdf33b47c47c57ff6',
    files: { 'usr/lib/libandroid-shmem.so': 'libandroid-shmem.so' } },
];

const out = join(__dirname, '..', 'android', 'app', 'src', 'main', 'jniLibs', 'arm64-v8a');
const stamp = join(__dirname, '..', 'android', 'app', 'build', 'proot-fetched'); // outside jniLibs, so it isn't packaged
const want = packages.map(p => p.sha256).join('\n');
const have = packages.every(p => Object.values(p.files).every(f => existsSync(join(out, f))));
if (have && existsSync(stamp) && readFileSync(stamp, 'utf8') === want) process.exit(0);

// A .deb is an `ar` archive: an 8-byte magic, then 60-byte headers each followed by the member's bytes.
function arMember(buf, prefix) {
  for (let at = 8; at < buf.length;) {
    const name = buf.toString('latin1', at, at + 16).trim().replace(/\/$/, '');
    const size = parseInt(buf.toString('latin1', at + 48, at + 58).trim(), 10);
    if (name.startsWith(prefix)) return { name, data: buf.subarray(at + 60, at + 60 + size) };
    at += 60 + size + (size % 2);
  }
  throw new Error('no ' + prefix + ' in package');
}

(async () => {
  mkdirSync(out, { recursive: true });
  mkdirSync(join(stamp, '..'), { recursive: true });
  const work = mkdtempSync(join(tmpdir(), 'texture-proot-'));
  try {
    for (const p of packages) {
      const res = await fetch(p.url);
      if (!res.ok) throw new Error(`${p.url}: ${res.status} (Termux may have moved on; see the note in this file)`);
      const deb = Buffer.from(await res.arrayBuffer());
      const got = createHash('sha256').update(deb).digest('hex');
      if (got !== p.sha256) throw new Error(`${p.url}: fingerprint ${got}, expected ${p.sha256}`);
      const data = arMember(deb, 'data.tar');
      const dir = mkdtempSync(join(work, 'deb-'));
      writeFileSync(join(dir, data.name), data.data);
      execFileSync('tar', ['-xf', data.name], { cwd: dir });
      for (const [from, to] of Object.entries(p.files)) copyFileSync(join(dir, 'data/data/com.termux/files', from), join(out, to));
    }
    writeFileSync(stamp, want);
    console.log('Put proot into ' + out);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
})().catch(e => { console.error(e.message); process.exit(1); });
