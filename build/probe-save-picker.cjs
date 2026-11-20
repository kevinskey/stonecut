// Does the save dialog work when the app runs over file:// (the MAS build)?
//
// Doc reported ⌘S hanging with no dialog in the App Store build, which is the
// only build that loads dist/index.html from disk. Everything else runs over
// https, where the File System Access API is known-good.
//
// Exits 0 with a report; never blocks longer than the timeout.
const { app, BrowserWindow } = require('electron');
const path = require('path');

const INDEX = path.join(__dirname, '..', 'dist', 'index.html');

app.on('ready', async () => {
  const win = new BrowserWindow({ show: true, width: 900, height: 600 });
  if (process.env.PROBE_URL) await win.loadURL(process.env.PROBE_URL); else await win.loadFile(INDEX);
  win.show(); win.focus(); app.focus({ steal: true });
  await new Promise((r) => setTimeout(r, 2500));

  const probe = await win.webContents.executeJavaScript(`(() => ({
    origin: location.origin,
    href: location.href.slice(0, 60),
    isSecureContext,
    hasSave: typeof window.showSaveFilePicker,
    hasOpen: typeof window.showOpenFilePicker,
    electron: /Electron\//.test(navigator.userAgent),
  }))()`);
  console.log('ENV', JSON.stringify(probe));

  // Call it the way the app does — inside a user gesture — and report whether
  // the promise settles at all within 6s.
  const called = await win.webContents.executeJavaScript(`
    (async () => {
      if (typeof window.showSaveFilePicker !== 'function') return 'absent';
      let settled = 'PENDING-NEVER-SETTLED';
      const p = window.showSaveFilePicker({ suggestedName: 'probe.stonecut' })
        .then(() => { settled = 'resolved'; })
        .catch((e) => { settled = e.name + ': ' + e.message; });
      await Promise.race([p, new Promise((r) => setTimeout(r, 6000))]);
      return settled;
    })()
  `, true);
  console.log('CALL', called);

  app.exit(0);
});
