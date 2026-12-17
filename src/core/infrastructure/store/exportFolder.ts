/** Saves exported files into a folder the user chose, never over an existing file. */

import { constants } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import type { ExportFolder } from '../../application/ports.ts';
import { AppError } from '../../errors.ts';

const MAX_SAME_NAME = 1000;
/** Characters Windows does not allow in a file name. */
const FORBIDDEN = /[\\/:*?"<>|]/g;

export class DiskExportFolder implements ExportFolder {
  async save(folder: string, name: string, sourcePath: string): Promise<string> {
    const clean = name.replace(FORBIDDEN, '_');
    const extension = path.extname(clean);
    const stem = clean.slice(0, clean.length - extension.length);
    for (let n = 1; n <= MAX_SAME_NAME; n++) {
      const candidate = n === 1 ? clean : `${stem} (${n})${extension}`;
      try {
        await copyFile(sourcePath, path.join(folder, candidate), constants.COPYFILE_EXCL);
        return candidate;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw new AppError('E-STO-003', (error as Error).message, { name: candidate }, { cause: error });
      }
    }
    throw new AppError('E-STO-003', `${MAX_SAME_NAME} files named like ${clean} exist in the folder`);
  }
}
