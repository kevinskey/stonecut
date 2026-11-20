// Blank-window guard for the Mac App Store build.
//
// The MAS build is the only one that loads dist/index.html over file://.
// `npm run dev` and the dmg build both load over http, so neither catches an
// absolute asset URL resolving to the filesystem root — which is exactly what
// got 1.0 (2) rejected under App Review 2.1(a) with "the app does not load its
// content after launch".
//
// Loads the built index.html headlessly and reports whether #root actually
// has children. Exit 0 = rendered, 1 = empty window.
const { app, BrowserWindow } = require('electron');
const path = require('path');

const INDEX = path.join(__dirname, '..', 'dist', 'index.html');

app.on('ready', async () => {
  const win = new BrowserWindow({ show: false, width: 1280, height: 800 });
  const failures = [];
  win.webContents.on('did-fail-load', (_e, code, desc, url) =>
    failures.push(`${code} ${desc} ${url}`));

  await win.loadFile(INDEX);
  // React needs a beat to mount after load fires.
  await new Promise((r) => setTimeout(r, 4000));

  const report = await win.webContents.executeJavaScript(`(() => {
    const root = document.querySelector('#root');
    return {
      rootExists: !!root,
      childCount: root ? root.childElementCount : 0,
      bodyText: (document.body.innerText || '').trim().slice(0, 120),
      errors: window.__probeErrors || [],
    };
  })()`);

  console.log('index.html      :', INDEX);
  console.log('#root exists    :', report.rootExists);
  console.log('#root children  :', report.childCount);
  console.log('visible text    :', JSON.stringify(report.bodyText));
  console.log('failed loads    :', failures.length ? failures : 'none');
  const ok = report.rootExists && report.childCount > 0;
  console.log(ok ? 'RESULT: RENDERED OK' : 'RESULT: BLANK WINDOW — DO NOT UPLOAD');
  app.exit(ok ? 0 : 1);
});
