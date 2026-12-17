/**
 * Settings: everything specific to one installation. Nothing here is ever committed: the
 * file lives in the data folder (see docs/configuration.md). Secrets (tokens, passwords) are
 * NOT in this file; they live in the SecretStore (encrypted with the OS key on the desktop).
 *
 * The schema is the single source of truth: the Settings screen, validation at the IPC
 * boundary and defaults all come from it. To add a setting: add it here with a default, then
 * show it in src/renderer/screens/SettingsScreen.tsx.
 */

import { z } from 'zod';
import { DEFAULT_MESSAGE_PATTERN } from '../domain/messagePattern.ts';

const url = z.string().trim().refine((v) => v === '' || /^https?:\/\/[^\s]+$/i.test(v), 'must start with http:// or https://');

export const AUTH_KINDS = ['bearer', 'basic', 'none'] as const;

const connection = z.object({
  baseUrl: url.default(''),
  authKind: z.enum(AUTH_KINDS).default('bearer'),
  /** For basic auth; the password itself is a secret. */
  username: z.string().default(''),
  timeoutMs: z.number().int().min(1000).max(600_000).default(30_000),
  retries: z.number().int().min(0).max(5).default(2),
});

export const settingsSchema = z.object({
  tracker: connection.extend({
    /** Empty: built from the title pattern (summary ~ "<prefix>"). */
    jql: z.string().default(''),
    /** The development panel's application types; "stash" is the code host's classic id. */
    devApplicationTypes: z.array(z.string().min(1)).min(1).default(['stash']),
  }).default(() => connectionDefaults({ jql: '', devApplicationTypes: ['stash'] })),
  codeHost: connection.default(() => connectionDefaults({})),
  network: z.object({
    /** "system": Chromium network stack with the OS trust store and proxy (desktop default).
     *  "node": Node's TLS, needed when a CA file is named or verification is off. */
    transport: z.enum(['system', 'node']).default('system'),
    caFile: z.string().nullable().default(null),
    verifyTls: z.boolean().default(true),
  }).default({ transport: 'system', caFile: null, verifyTls: true }),
  titlePattern: z.object({
    prefix: z.string().default(''),
    docTypes: z.array(z.string().trim().min(1)).default([]),
    separator: z.string().min(1).default('//'),
    itemPrefix: z.string().default('AI-'),
    /** How the team writes commit messages (domain/messagePattern.ts); empty: no pattern. */
    commitMessage: z.string().trim().max(200).default(DEFAULT_MESSAGE_PATTERN),
  }).default({ prefix: '', docTypes: [], separator: '//', itemPrefix: 'AI-', commitMessage: DEFAULT_MESSAGE_PATTERN }),
  documents: z.object({
    include: z.array(z.string().min(1)).min(1).default(['*.docx']),
    exclude: z.array(z.string()).default(['~$*']),
  }).default({ include: ['*.docx'], exclude: ['~$*'] }),
  compare: z.object({
    /** "auto": Word when available, else the built-in engine. */
    engine: z.enum(['auto', 'word', 'openxml']).default('auto'),
    /** When Word fails, try the built-in engine and say so on the result. */
    fallbackToBuiltIn: z.boolean().default(true),
    // Passed to PowerShell as an argument: a leading dash would be read as a parameter name.
    author: z.string().trim().min(1).refine((v) => !v.startsWith('-'), 'must not start with a dash').default('bts-change'),
    wordTimeoutMs: z.number().int().min(10_000).max(3_600_000).default(300_000),
  }).default({ engine: 'auto', fallbackToBuiltIn: true, author: 'bts-change', wordTimeoutMs: 300_000 }),
  /** The local agent (opencode) that looks into changes the rules leave open, before an export. */
  investigation: z.object({
    /** Program name or absolute path. */
    program: z.string().trim().min(1).max(1000).regex(/^[^"%\r\n]+$/, 'must not hold quotes or percent signs').default('opencode'),
    /** "provider/model" as `opencode models` lists them; empty: opencode's own default. */
    model: z.string().trim().max(200).regex(/^([\w@][\w.:/@-]*)?$/, 'must look like provider/model').default(''),
    /** How long the model may give no sign of life (no word, no tool) before the run pauses. */
    timeoutMs: z.number().int().min(60_000).max(7_200_000).default(1_200_000),
    /** Changes asked at a time: fewer come back sooner, more read the material less often. */
    batch: z.number().int().min(1).max(50).default(8),
  }).default({ program: 'opencode', model: '', timeoutMs: 1_200_000, batch: 8 }),
  logging: z.object({
    level: z.enum(['debug', 'info', 'warn', 'error']).default('debug'),
    retentionDays: z.number().int().min(1).max(3650).default(60),
  }).default({ level: 'debug', retentionDays: 60 }),
});

function connectionDefaults<T extends object>(extra: T) {
  return { baseUrl: '', authKind: 'bearer' as const, username: '', timeoutMs: 30_000, retries: 2, ...extra };
}

export type Settings = z.infer<typeof settingsSchema>;
export type SettingsInput = z.input<typeof settingsSchema>;

export const defaultSettings = (): Settings => settingsSchema.parse({});

/** Names of the secrets the SecretStore holds. */
export const SECRET_NAMES = ['tracker.token', 'tracker.password', 'codeHost.token', 'codeHost.password'] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

/** Where secrets live. Desktop: encrypted with the OS key (Electron safeStorage / DPAPI). */
export interface SecretStore {
  get(name: SecretName): Promise<string | null>;
  set(name: SecretName, value: string | null): Promise<void>;
  /** Words for the UI: how secrets are protected on this machine. */
  readonly protection: string;
}

export interface SettingsRepository {
  load(): Promise<Settings>;
  save(settings: Settings): Promise<void>;
  /** Absolute path of the settings file, shown in Settings and Diagnostics. */
  readonly location: string;
}

/** What is missing before the app can talk to the servers; empty when ready. */
export const missingSettings = (settings: Settings): string[] => {
  const missing: string[] = [];
  if (!settings.tracker.baseUrl) missing.push('Issue tracker URL');
  if (!settings.codeHost.baseUrl) missing.push('Code host URL');
  if (!settings.titlePattern.prefix.trim()) missing.push('Title prefix');
  if (!settings.titlePattern.docTypes.length) missing.push('Document types');
  return missing;
};
