// The starter set: a few packages offered once, right after the first sign-in on a device, on a screen of welcome.js.
// Nothing installs until you press the button; Browse catalog marks the same packages as recommended.
//
// The list is the one place to change. A package belongs here when it is widely used, maintained, openly licensed,
// needs no key, has no native parts (a phone has no compiler) and works without Pi's terminal interface.
// name: on npm. about: one short line. icon: Lucide paths. source: where it installs from, when that is not npm.
const starterSet = [
  { name: 'pi-web-access', title: 'Web search', about: 'No key needed',
    icon: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>' },
  { name: 'pi-subagents', title: 'Subagents', about: 'Helpers for big tasks',
    icon: '<rect width="8" height="8" x="3" y="3" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect width="8" height="8" x="13" y="13" rx="2"/>' },
];
const isStarter = name => starterSet.some(pkg => pkg.name === name);
const starterSource = pkg => pkg.source ?? 'npm:' + pkg.name;

const starter = { device: null, missing: null };
const starterSeen = device => 'starterSet:' + (device === 'local' ? localStorage.getItem('textureServer') ?? 'local' : device);
const starterPlace = device => device !== 'local' ? deviceOf(device).name : pi.hub ? 'this phone' : pi.remote ? 'the server' : 'this computer';
async function starterMissing(device) {
  const { packages } = await pkgCallOn(device, 'packages');
  return starterSet.filter(pkg => !packages.some(({ source }) => source === starterSource(pkg) || source === 'npm:' + pkg.name || source.startsWith('npm:' + pkg.name + '@')));
}
// As signing in begins (openLogin), so the screen can follow it at once. Only for a device's first sign-in.
function prepareStarterSet(device, providers) {
  starter.device = device; starter.missing = null;
  if (providers.some(p => p.signedIn) || localStorage.getItem(starterSeen(device))) return;
  starter.missing = starterMissing(device).catch(() => []);
}
// Signed in: offers what the device lacks. onEnd(added) comes when you are through, with the titles of what was
// installed; onEnd(null) when there was nothing to offer. clear(): whether the screen is free, asked once the list is here.
async function offerStarterSet(device, onEnd, clear = () => true) {
  const missing = starter.device === device && starter.missing;
  starter.missing = null;
  const packages = missing ? await Promise.race([missing, new Promise(resolve => setTimeout(resolve, 8000, []))]) : [];
  if (!packages.length || !clear()) return onEnd(null);
  localStorage.setItem(starterSeen(device), '1');
  showStarterSet(device, packages, onEnd);
}

function showStarterSet(device, packages, onEnd) {
  const el = loginEl, rows = packages.map(pkg => {
    const toggle = el('input', { type: 'checkbox', className: 'pkg-switch', id: 'starter-' + pkg.name, checked: true, onchange: () => renderStart() });
    toggle.setAttribute('role', 'switch');
    const icon = el('span', { className: 'starter-icon', innerHTML: '<svg viewBox="0 0 24 24" aria-hidden="true">' + pkg.icon + '</svg>' }); // fixed paths from above
    const about = el('small', { textContent: pkg.about });
    const page = iconButton('page', 'About ' + pkg.name, () => openStarterPage(pkg));
    const mark = el('span', { className: 'starter-mark' });
    const row = el('li', {}, icon, el('label', { htmlFor: toggle.id }, el('strong', { textContent: pkg.title }), about), page, toggle, mark);
    // state: 'waiting', 'now', 'done' or 'failed', once installing has begun
    return { pkg, row, toggle, set(state, text = pkg.about) { this.state = row.dataset.state = state; about.textContent = text; mark.title = text; } };
  });
  const details = el('details', { hidden: true }, el('summary', { textContent: 'Details' }), el('pre'));
  const start = loginButton('', () => install(rows.filter(r => r.toggle.checked && r.state !== 'done')), 'primary');
  const skip = loginButton('Skip', () => leave());
  let installing = false, left = false;
  const added = () => rows.filter(r => r.state === 'done').map(r => r.pkg.title);
  function leave() {
    if (left) return;
    left = true;
    onEnd(added()); // an install underway goes on, and says so in the chat when it ends
  }
  function renderStart() {
    const count = rows.filter(r => r.toggle.checked).length;
    start.textContent = count ? 'Install ' + count : 'Install';
    start.disabled = !count;
  }
  async function install(chosen) {
    if (installing || !chosen.length) return;
    if (packageBusy) return head('Another package is installing', 'Try again in a moment.');
    installing = true;
    packageBusy = true; // one package change at a time, here and in the Packages tab
    signingIn = pi.hub && device === 'local' ? 'Installing packages' : null; keepRunning();
    head('Installing', 'This can take a few minutes. You can go on meanwhile.');
    list.classList.add('installing');
    details.hidden = true; start.hidden = true; skip.textContent = 'Continue';
    for (const r of chosen) r.set('waiting');
    for (const r of rows) r.row.classList.toggle('unpicked', !r.state);
    const problems = [];
    for (const r of chosen) {
      r.set('now', 'Installing…');
      packageStatus('Installing ' + r.pkg.title + '…');
      try { await pkgCallOn(device, 'installPackage', starterSource(r.pkg)); r.set('done', 'Installed'); }
      catch (err) {
        // The connection may have dropped while the device went on: what it has now decides.
        if (await starterMissing(device).then(missing => !missing.includes(r.pkg), () => false)) { r.set('done', 'Installed'); continue; }
        r.set('failed', 'Didn’t install');
        problems.push(r.pkg.name + ': ' + cleanError(err));
      }
    }
    installing = packageBusy = false;
    signingIn = null; keepRunning();
    packageStatus('');
    if (device === pkgDevice && installed) loadInstalled(); else if (pkgServers().length) loadOtherPackages();
    const done = chosen.filter(r => r.state === 'done').map(r => r.pkg.title), failed = chosen.filter(r => r.state === 'failed').map(r => r.pkg.title);
    if (left) {
      if (active) notice([done.length && 'Installed ' + listNames(done) + '. Chats you start next use it.', failed.length && listNames(failed) + ' didn’t install. Try again in Packages.'].filter(Boolean).join(' '));
      return;
    }
    if (!failed.length) return leave();
    head(listNames(failed) + ' didn’t install', 'Try again, or add it later in Packages.');
    details.querySelector('pre').textContent = problems.join('\n\n');
    details.hidden = false; start.hidden = false; start.disabled = false; start.textContent = 'Try again';
  }
  const list = el('ul', { className: 'starter-list' }, ...rows.map(r => r.row));
  const head = textureWelcome.page('starter', { title: 'A few extras?', text: 'Packages for Pi. They run code on ' + starterPlace(device) + '.', onBack: leave }, [list, details], [start, skip]);
  renderStart();
}

// A package's own page, over the setup: the catalog's window, where Back returns here and there is nothing to install.
// The window is a part of the Packages view, so it leaves that while the view may be hidden.
function openStarterPage(pkg) {
  const dialog = $('catalog-dialog'), place = dialog.nextElementSibling, view = dialog.parentNode;
  document.body.append(dialog);
  dialog.classList.add('starter-page');
  dialog.addEventListener('close', () => { dialog.classList.remove('starter-page'); view.insertBefore(dialog, place); }, { once: true });
  dialog.showModal();
  openPackagePage({ name: pkg.name, inCatalog: true });
  $('package-back').lastChild.textContent = 'Back';
}
const closeStarterPage = () => { if ($('catalog-dialog').matches('.starter-page')) $('catalog-dialog').close(); };
$('package-back').addEventListener('click', closeStarterPage);
$('catalog-dialog').addEventListener('cancel', closeStarterPage);
