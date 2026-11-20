// End-to-end check of ⌘S in the packaged (file://) build.
//
// Dispatches the real keyboard shortcut at the loaded app and asserts a
// download actually starts — the MAS build used to hang here because
// showSaveFilePicker never settles off http(s).
const { app, BrowserWindow, session } = require('electron');
const path = require('path');
const os = require('os');

const INDEX = path.join(__dirname, '..', 'dist', 'index.html');
const OUT = path.join(os.tmpdir(), 'stonecut-probe-cmd-s.stonecut');

app.on('ready', async () => {
  let got = null;
  session.defaultSession.on('will-download', (_e, item) => {
    got = { name: item.getFilename() };
    item.setSavePath(OUT);
    item.once('done', (_ev, state) => { got.state = state; });
  });

  const win = new BrowserWindow({ show: false, width: 1100, height: 760 });
  await win.loadFile(INDEX);
  await new Promise((r) => setTimeout(r, 2500));

  const flags = await win.webContents.executeJavaScript(
    `({ proto: location.protocol, picker: typeof window.showSaveFilePicker })`,
  );
  console.log('ENV', JSON.stringify(flags));

  await win.webContents.executeJavaScript(
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true })), true`,
    true,
  );
  await new Promise((r) => setTimeout(r, 3000));

  const status = await win.webContents.executeJavaScript(
    `(document.body.innerText.match(/Saved [^\\n]*/) || ['(no "Saved" text in the UI)'])[0]`,
  );
  console.log('DOWNLOAD', JSON.stringify(got));
  console.log('STATUS', status);
  app.exit(got && got.state === 'completed' ? 0 : 1);
});
