/**
 * The preload script: exposes exactly `window.bts` (see BtsBridge in src/shared/api.ts) and
 * nothing else of Electron or Node to the page.
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { BtsBridge, JobView } from '../shared/api.ts';
import { INVOKE_CHANNEL, JOB_CHANNEL, NAV_CHANNEL } from '../shared/channels.ts';

const bridge: BtsBridge = {
  invoke: (method, ...args) => ipcRenderer.invoke(INVOKE_CHANNEL, method, args),
  onJob: (listener) => {
    const handler = (_event: IpcRendererEvent, job: JobView): void => listener(job);
    ipcRenderer.on(JOB_CHANNEL, handler);
    return () => ipcRenderer.removeListener(JOB_CHANNEL, handler);
  },
  onNavigate: (listener) => {
    const handler = (_event: IpcRendererEvent, command: 'back'): void => listener(command);
    ipcRenderer.on(NAV_CHANNEL, handler);
    return () => ipcRenderer.removeListener(NAV_CHANNEL, handler);
  },
  platform: process.platform,
};

contextBridge.exposeInMainWorld('bts', bridge);
