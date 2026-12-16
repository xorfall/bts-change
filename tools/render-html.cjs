/**
 * Renders an HTML file to a PNG offscreen (no window shown), for design drafts:
 *   npx electron tools/render-html.cjs <file.html> <out.png> [1440x900] [light|dark]
 */
const { app, BrowserWindow } = require('electron');
const { writeFileSync } = require('node:fs');
const path = require('node:path');

const [file, out, size = '1440x900', theme = 'light'] = process.argv.slice(2);
const [width, height] = size.split('x').map(Number);

app.whenReady().then(async () => {
  const window = new BrowserWindow({ width, height, show: false, webPreferences: { offscreen: false } });
  await window.loadFile(path.resolve(file));
  await window.webContents.executeJavaScript(`document.documentElement.dataset.theme = '${theme}'`);
  await new Promise((r) => setTimeout(r, 500));
  const image = await window.webContents.capturePage();
  writeFileSync(out, image.toPNG());
  app.quit();
});
