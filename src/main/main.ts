/**
 * The Electron main process: one window, the core, the IPC door, crash capture.
 *
 * Data folder: `BTS_CHANGE_DATA` if set, else Electron's userData folder
 * (Windows: %APPDATA%\bts-change). Everything the app keeps is there (see composition.ts).
 *
 * Crash capture: uncaught exceptions and unhandled rejections in this process, a window's
 * renderer dying, and child processes dying are all logged with stack and reason before
 * anything else happens, so a photo of Diagnostics tells what went wrong.
 */

import { app, BrowserWindow, Menu, safeStorage, session } from 'electron';
import path from 'node:path';
import { composeCore, type ComposedCore } from '../core/composition.ts';
import { getLogger } from '../core/observability/log.ts';
import type { SecretCipher } from '../core/infrastructure/settingsFiles.ts';
import { ElectronNetTransport } from './electronTransport.ts';
import { registerIpc } from './ipc.ts';
import { NAV_CHANNEL } from '../shared/channels.ts';
import { captureScreens } from './screens.ts';

const log = getLogger('app');
const DEV_SERVER = process.env.BTS_CHANGE_DEV_SERVER; // set by `npm run dev`
const SCREENS = process.env.BTS_CHANGE_SCREENS; // set by `npm run screens`: pictures, then quit
/** JSON settings and secrets applied once at start when no settings exist (demo, screens). */
const SEED = process.env.BTS_CHANGE_SEED;

const cipher = async (): Promise<SecretCipher> => {
  if (await safeStorage.isAsyncEncryptionAvailable()) {
    return {
      protection: process.platform === 'win32' ? 'Encrypted for this Windows account (DPAPI)'
        : process.platform === 'darwin' ? 'Encrypted with the macOS Keychain' : 'Encrypted with the system key store',
      encrypt: async (plain) => (await safeStorage.encryptStringAsync(plain)).toString('base64'),
      decrypt: async (stored) => {
        const result = await safeStorage.decryptStringAsync(Buffer.from(stored, 'base64'));
        return typeof result === 'string' ? result : result.result;
      },
    };
  }
  log.warn('secrets.unencrypted', 'The system offers no encryption; secrets are stored as text');
  return {
    protection: 'Not encrypted: the system offers no encryption here',
    encrypt: async (plain) => `plain:${plain}`,
    decrypt: async (stored) => (stored.startsWith('plain:') ? stored.slice(6) : stored),
  };
};

const createWindow = (): BrowserWindow => {
  const size = (process.env.BTS_CHANGE_WINDOW ?? '1440x900').split('x').map(Number);
  const window = new BrowserWindow({
    width: size[0] ?? 1440,
    height: size[1] ?? 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    title: 'bts-change',
    backgroundColor: '#f6f4ef',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  if (!SCREENS) window.once('ready-to-show', () => window.show());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Windows sends the mouse's back button and the keyboard's Back key as an app command.
  window.on('app-command', (_event, command) => {
    if (command === 'browser-backward') window.webContents.send(NAV_CHANNEL, 'back');
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://') && !(DEV_SERVER && url.startsWith(DEV_SERVER))) event.preventDefault();
  });
  window.webContents.on('render-process-gone', (_e, details) => log.error('window.gone', `Window process ended: ${details.reason}`, { reason: details.reason, exitCode: details.exitCode }));
  window.webContents.on('unresponsive', () => log.warn('window.unresponsive', 'The window stopped responding'));
  window.webContents.on('console-message', (event) => {
    const { level, message, lineNumber, sourceId } = event as unknown as { level: string; message: string; lineNumber: number; sourceId: string };
    if (level === 'error' || level === 'warning') log.warn('window.console', message, { level, line: lineNumber, source: sourceId });
  });
  if (DEV_SERVER) void window.loadURL(DEV_SERVER);
  else void window.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  return window;
};

let composed: ComposedCore | null = null;

const start = async (): Promise<void> => {
  const dataDir = process.env.BTS_CHANGE_DATA || app.getPath('userData');
  composed = composeCore({
    dataDir,
    cipher: await cipher(),
    systemTransport: new ElectronNetTransport(),
    console: !app.isPackaged,
    wordScriptPath: path.join(app.getAppPath(), 'dist', 'main', 'compare-docx.ps1'),
    environment: { app: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome, packaged: app.isPackaged },
  });
  const core = composed.core;
  // Links open only to the configured servers; refreshed from settings on focus and after jobs.
  let trustedOrigins: string[] = [];
  const pickFile = SCREENS ? process.env.BTS_CHANGE_PICK_FILE : undefined;
  registerIpc(core, composed.ring, () => trustedOrigins, SCREENS ? { pickFileFor: () => pickFile ?? null, pickFolderFor: () => dataDir } : {});
  const refreshOrigins = (): void => {
    void core.settingsView().then((view) => {
      trustedOrigins = [view.settings.tracker.baseUrl, view.settings.codeHost.baseUrl].filter(Boolean).map((u) => new URL(u).origin);
    }).catch((error: unknown) => log.warn('origins.unreadable', 'Settings could not be read for link checks', { error: String(error) }));
  };
  refreshOrigins();
  core.jobs.onChange(() => refreshOrigins());
  app.on('browser-window-focus', refreshOrigins);

  // The page may load nothing from outside the app.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws://localhost:*; object-src 'none'; frame-src 'none'",
    ] } });
  });
  Menu.setApplicationMenu(null);
  const ready = SEED ? seed(core, SEED) : Promise.resolve();
  void ready.then(() => {
    const window = createWindow();
    if (SCREENS) {
      window.webContents.once('did-finish-load', () => {
        void captureScreens(window, SCREENS, async () => {
          // A full refresh first, so the pictures show synced and compared findings.
          if (process.env.BTS_CHANGE_SCREENS_REFRESH !== '0') await runToEnd(core, () => core.startJob({ kind: 'refresh', keys: [] }));
        }).finally(() => app.quit());
      });
    }
  });
};

const seed = async (core: ComposedCore['core'], text: string): Promise<void> => {
  try {
    const view = await core.settingsView();
    if (!view.missing.length) return;
    const { settings, secrets } = JSON.parse(text) as { settings: unknown; secrets: Record<string, string> };
    await core.saveSettings(settings, secrets as never);
    log.info('seed.applied', 'Seed settings applied');
  } catch (error) {
    log.error('seed.failed', 'Seed settings could not be applied', {}, error);
  }
};

const runToEnd = (core: ComposedCore['core'], start: () => { id: number }): Promise<void> => new Promise((resolve) => {
  const job = start();
  const stop = core.jobs.onChange((view) => {
    if (view.id === job.id && view.state !== 'running') {
      stop();
      resolve();
    }
  });
});

process.on('uncaughtException', (error) => {
  log.error('process.uncaught', 'Uncaught exception in the main process', {}, error);
  composed?.flushLogs();
});
process.on('unhandledRejection', (reason) => {
  log.error('process.unhandled_rejection', 'Unhandled promise rejection in the main process', {}, reason);
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });
  app.on('child-process-gone', (_e, details) => log.error('child.gone', `A helper process ended: ${details.type} ${details.reason}`, { ...details }));
  app.whenReady().then(start).catch((error: unknown) => {
    log.error('app.start_failed', 'The app could not start', {}, error);
    composed?.flushLogs();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    log.info('app.quit', 'Quitting');
    composed?.close();
  });
}
