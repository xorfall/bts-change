/**
 * Settings and secrets on disk, in the data folder.
 *
 * - `settings.json`: plain settings (no secrets). Written atomically; an unreadable file is
 *   reported (E-CFG-002) and never silently replaced by defaults.
 * - `secrets.json`: each secret encrypted by a `SecretCipher`. On the desktop the cipher is
 *   Electron's safeStorage (Windows DPAPI: only this Windows user can decrypt). The file is
 *   useless on another machine or account.
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../errors.ts';
import { registerSecret } from '../observability/redact.ts';
import { settingsSchema, type SecretName, type SecretStore, type Settings, type SettingsRepository } from '../application/settings.ts';

const atomicWrite = async (file: string, text: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await writeFile(temp, text, 'utf8');
  await rename(temp, file);
};

export class JsonSettingsRepository implements SettingsRepository {
  readonly location: string;

  constructor(file: string) {
    this.location = file;
  }

  async load(): Promise<Settings> {
    if (!existsSync(this.location)) return settingsSchema.parse({});
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.location, 'utf8'));
    } catch (error) {
      throw new AppError('E-CFG-002', `settings file cannot be read: ${(error as Error).message}`, { file: this.location }, { cause: error });
    }
    const parsed = settingsSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new AppError('E-CFG-002', `${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid'}`, { file: this.location });
    }
    return parsed.data;
  }

  async save(settings: Settings): Promise<void> {
    await atomicWrite(this.location, `${JSON.stringify(settings, null, 2)}\n`);
  }
}

export interface SecretCipher {
  /** Words for the UI, e.g. "Encrypted with this Windows account (DPAPI)". */
  readonly protection: string;
  encrypt(plain: string): Promise<string>;
  decrypt(stored: string): Promise<string>;
}

/** For tests and tools only: stores secrets as given. */
export const plainCipher: SecretCipher = {
  protection: 'Not encrypted (development only)',
  encrypt: async (plain) => plain,
  decrypt: async (stored) => stored,
};

export class FileSecretStore implements SecretStore {
  private readonly file: string;
  private readonly cipher: SecretCipher;

  constructor(file: string, cipher: SecretCipher) {
    this.file = file;
    this.cipher = cipher;
  }

  get protection(): string {
    return this.cipher.protection;
  }

  private async all(): Promise<Record<string, string>> {
    if (!existsSync(this.file)) return {};
    try {
      return JSON.parse(await readFile(this.file, 'utf8')) as Record<string, string>;
    } catch (error) {
      throw new AppError('E-CFG-002', `secrets file cannot be read: ${(error as Error).message}`, { file: this.file }, { cause: error });
    }
  }

  async get(name: SecretName): Promise<string | null> {
    const stored = (await this.all())[name];
    if (!stored) return null;
    let value: string;
    try {
      value = await this.cipher.decrypt(stored);
    } catch (error) {
      throw new AppError('E-CFG-003', `${name} cannot be decrypted on this account; enter it again`, { name }, { cause: error });
    }
    registerSecret(value);
    return value;
  }

  async set(name: SecretName, value: string | null): Promise<void> {
    const all = await this.all();
    if (value) {
      registerSecret(value);
      all[name] = await this.cipher.encrypt(value);
    } else delete all[name];
    await atomicWrite(this.file, `${JSON.stringify(all, null, 2)}\n`);
  }
}
