/** IPC channel names, kept free of runtime imports so the sandboxed preload stays tiny. */
export const INVOKE_CHANNEL = 'bts:invoke';
export const JOB_CHANNEL = 'bts:job';
export const NAV_CHANNEL = 'bts:navigate';
