// Run after build:ui with Playwright on NODE_PATH. Never invokes the native installer.
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

async function check(browser) {
  const page = await browser.newPage({ viewport: { width: 640, height: 720 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(3000);
  await page.addInitScript(() => {
    const local = {
      platform: 'win32', arch: 'x86_64', here: false, installedVersion: null,
      hasCode: true, cudaReady: true, binDir: 'C:\\Users\\demo\\AppData\\Local\\Lumen\\bin',
      localWorkspace: false, localDetails: {}, lancePresent: false, llvmHere: false, driverReady: false,
    };
    window.probe = local;
    window.__TAURI__ = {
      window: { getCurrentWindow: () => ({}) },
      event: { listen: async (_, listener) => { window.progress = payload => listener({ payload }); } },
      core: { invoke: async (command, args) => {
        switch (command) {
          case 'probe_local': return local;
          case 'fetch_releases': return {
            versions: local.localWorkspace
              ? { lumen: ['local (workspace)', 'latest'], ext: ['local (workspace)', 'latest'] }
              : { lumen: ['v0.88.0', 'v0.87.0'], ext: ['latest', 'v1.0.0'] },
            privateOrOffline: local.localWorkspace,
          };
          case 'run_doctor': return { ...local, compilerVersion: '0.88.0', onPath: true };
          case 'install':
            window.options = args;
            return new Promise(resolve => { window.finish = resolve; });
          case 'cancel_install': return window.finish({ canceled: true, message: 'Canceled' });
          case 'uninstall': return { ok: true, message: 'Removed' };
          default: throw Error(command);
        }
      } },
    };
  });
  await page.goto(pathToFileURL('ui/index.html').href);
  await page.waitForFunction(() => !document.getElementById('btnInstall').disabled);
  await page.evaluate(() => document.fonts.ready);
  const visible = id => page.locator('#' + id).waitFor({ state: 'visible' });
  const click = id => page.locator('#' + id).click();
  const capture = async name => {
    const fits = await page.evaluate(() => {
      const main = document.querySelector('main');
      const actions = main.querySelector('section:not([hidden]) .actions');
      return actions.offsetTop + actions.offsetHeight <= main.clientHeight && main.scrollWidth <= main.clientWidth;
    });
    assert.ok(fits, name + ' should fit without scrolling');
    if (!process.env.PREVIEW) return;
    await page.waitForTimeout(1050);
    await page.screenshot({ path: 'dist/' + name + '.png' });
  };
  // Exercise both compositions and verify motion on the actual illustration.
  await page.setViewportSize({ width: 960, height: 690 });
  await page.locator('body > aside .vista').waitFor();
  await capture('desktop');
  const animated = await page.evaluate(() => {
    const parts = ['.gaze', '.chest', '.eye', '.ear', '.ribbon', '.plume'];
    return parts.map(selector => document.querySelector(selector).getAnimations()
      .some(anim => anim.playState === 'running' && anim.effect.getKeyframes().length > 1));
  });
  assert.ok(animated.every(Boolean), 'Each part of the seated wolf must animate');
  await page.setViewportSize({ width: 640, height: 720 });
  await page.locator('#viewIdle aside .vista').waitFor();
  await capture('setup');
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  const first = await theme();
  await click('btnTheme');
  assert.notEqual(await theme(), first);
  await capture('light');
  await click('btnTheme');
  await click('btnMotion');
  const running = () => page.evaluate(() => document.getAnimations().filter(a => a.playState === 'running').length);
  assert.equal(await running(), 0);
  assert.ok(await page.locator('.gaze').evaluate(el => el.getAnimations()
    .some(anim => anim.playState === 'paused')));
  await click('btnMotion');
  assert.ok(await running() > 0);
  await page.selectOption('#selLumen', 'v0.87.0');
  await click('chkExt');
  await page.locator('#selExt').waitFor({ state: 'hidden' });
  await click('chkExt');
  await page.selectOption('#selExt', 'v1.0.0');
  await click('btnInstall');
  await visible('viewBusy');
  assert.deepEqual(await page.evaluate(() => window.options), { tag: 'v0.87.0', extTag: 'v1.0.0', withLlvm: true });
  await page.evaluate(() => {
    const stages = ['Resolving artifacts','Downloading Compiler & LSP','Installing LLVM native toolchain','Installing VS Code extension','Registering PATH & verifying'].map((label, i) => ({
      id: String(i), label, status: ['done','active','active','active','pending'][i],
      detail: i === 0 ? 'Release resolved' : undefined,
    }));
    window.progress({ progress: 45, stages });
    const row = document.querySelector('#stageList li');
    window.progress({ status: 'Downloading toolchain...', progress: 56, speedBps: 6400000, downloadedBytes: 56000000, totalBytes: 100000000, stages });
    if (document.querySelector('#stageList li') !== row) throw Error('Stage animation restarted');
  });
  assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuenow'), '56');
  await capture('progress');
  await page.evaluate(() => window.finish({ ok: true, message: 'Installed Lumen 0.88.0 · Lumenlance LSP · LLVM native backend · VS Code ext. Open a new terminal to run `lumen`.' }));
  await visible('viewDone');
  await capture('done');
  await click('btnDoneBack');
  await click('btnDoctor');
  await visible('doctorMatrix');
  assert.equal(await page.locator('.doc-row').count(), 7);
  await capture('doctor');
  await click('btnDoneBack');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 500, height: 620 });
  await click('btnInstall');
  await click('btnCancel');
  await visible('viewDone');
  assert.match(await page.textContent('#doneTitle'), /cancel/i);
  await click('btnDoneBack');
  await page.evaluate(() => Object.assign(window.probe, { here: true, llvmHere: true, installedVersion: '0.88.0', platform: 'linux', binDir: '/home/' + 'a'.repeat(90) + '/bin' }));
  await click('btnRefresh');
  await visible('btnUninstall');
  await capture('compact');
  assert.equal(await running(), 0);
  assert.ok(await page.evaluate(() => document.querySelector('main').scrollWidth <= innerWidth));
  await click('btnUninstall');
  await visible('viewDone');
  await click('btnDoneBack');
  await click('btnDoctor');
  await visible('doctorMatrix');
  await capture('compact-doctor');
  await click('btnDoneBack');
  await page.evaluate(() => Object.assign(window.probe, { localWorkspace: true, localDetails: { ext: true } }));
  await click('btnRefresh');
  await visible('envNotice');
  await capture('offline');
  await click('btnInstall');
  assert.equal(await page.evaluate(() => window.options.tag), 'local (workspace)');
  await page.evaluate(() => window.finish({ ok: false, message: 'Release unavailable' }));
  await visible('viewDone');
  assert.match(await page.textContent('#doneTitle'), /failed/i);
  assert.deepEqual(errors, []);
  console.log('PASS themes, motion, layout, releases, stages, completion, doctor, cancel, uninstall, offline and failure');
}

(async () => {
  const browser = await chromium.launch();
  try { await check(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
