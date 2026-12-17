/**
 * Error codes: every failure the user may see carries a short, photographable code.
 *
 * Why codes: the operator cannot copy logs off the machine. A code such as `E-TRK-401` read
 * from a screen photo identifies the failure class, and the trace reference (`ref`) shown next
 * to it finds every log line of that operation (Diagnostics query `ref:<ref>`).
 *
 * Adding a failure class: add one entry to `CATALOG`. Keep a code stable forever; change its
 * title or hint freely. Prefixes: TRK issue tracker, HOST code host, DOC documents,
 * CFG configuration, AGT the local agent, NET network/TLS, IMP imported files, STO storage, APP everything else.
 */

export interface ErrorSpec {
  readonly title: string;
  readonly hint: string;
}

export const CATALOG = {
  'E-CFG-001': { title: 'Settings missing', hint: 'Open Settings and fill in the connections.' },
  'E-CFG-002': { title: 'Settings invalid', hint: 'Open Settings; the field named in the details is wrong.' },
  'E-CFG-003': { title: 'Credential not set', hint: 'Enter the access token in Settings.' },
  'E-NET-001': { title: 'Host not reachable', hint: 'Check the base URL and that the server is reachable from this machine.' },
  'E-NET-002': { title: 'TLS certificate rejected', hint: 'The server certificate is not trusted on this machine; install the corporate root CA or set a CA file in Settings.' },
  'E-NET-003': { title: 'Request timed out', hint: 'The server answered too slowly; raise the timeout in Settings or retry.' },
  'E-TRK-400': { title: 'Issue tracker rejected the query', hint: 'The query in Settings is invalid; the details hold the server message.' },
  'E-TRK-401': { title: 'Issue tracker rejected the credentials', hint: 'The token is wrong or expired; create a new personal access token.' },
  'E-TRK-403': { title: 'Issue tracker denied access', hint: 'The account cannot see this project or issue.' },
  'E-TRK-404': { title: 'Issue not found', hint: 'The issue was moved, deleted or the key is wrong.' },
  'E-TRK-500': { title: 'Issue tracker failed', hint: 'The server reported an internal error; retry later.' },
  'E-TRK-DEV': { title: 'Development data not available', hint: 'The development panel endpoint did not answer; check the application type in Settings.' },
  'E-TRK-FMT': { title: 'Issue tracker answer not understood', hint: 'The answer did not have the expected shape; the details name the field.' },
  'E-HOST-400': { title: 'Code host rejected the request', hint: 'The server message is in the details.' },
  'E-HOST-401': { title: 'Code host rejected the credentials', hint: 'The token is wrong or expired; create a new HTTP access token.' },
  'E-HOST-403': { title: 'Code host denied access', hint: 'The account cannot read this repository.' },
  'E-HOST-404': { title: 'Not found on the code host', hint: 'The repository, commit or file does not exist (any more).' },
  'E-HOST-500': { title: 'Code host failed', hint: 'The server reported an internal error; retry later.' },
  'E-HOST-FMT': { title: 'Code host answer not understood', hint: 'The answer did not have the expected shape; the details name the field.' },
  'E-HOST-RNG': { title: 'Document versions could not be chosen', hint: 'No base or head version was found for the document; choose them by hand.' },
  'E-DOC-001': { title: 'Document is not a valid docx', hint: 'The file is damaged or not a Word document.' },
  'E-DOC-002': { title: 'Word compare failed', hint: "Word could not compare the versions; the details hold Word's message." },
  'E-DOC-003': { title: 'Word compare timed out', hint: 'Word did not finish in time; close stuck WINWORD processes and retry.' },
  'E-DOC-004': { title: 'No compare engine available', hint: 'Install Word or allow the built-in engine in Settings.' },
  'E-DOC-005': { title: 'Built-in compare failed', hint: 'The built-in engine could not compare these versions; see details.' },
  'E-DOC-006': { title: 'Change activity could not be written', hint: 'The comparison could not be turned into a labelled document; see details.' },
  'E-AGT-001': { title: 'opencode not found', hint: 'Install opencode, or name its program in Settings › Investigation.' },
  'E-AGT-002': { title: 'Investigation failed', hint: "opencode stopped with an error; the details hold its message. Try the same model in opencode itself." },
  'E-AGT-003': { title: 'Investigation timed out', hint: 'The agent did not finish in time; raise the time limit in Settings › Investigation.' },
  'E-AGT-004': { title: 'The agent gave no usable answer', hint: 'Its reply was not in the asked form, twice; try again or choose another model in Settings › Investigation.' },
  'E-AGT-005': { title: 'Investigation stopped', hint: 'You stopped it; what was found until then is kept.' },
  'E-AGT-006': { title: 'The model refused: quota or rate limit', hint: 'What was decided is kept. Continue when the quota is free again, or change the model in Settings › Investigation first.' },
  'E-IMP-001': { title: 'File is not an Excel workbook', hint: 'Save it as .xlsx (Excel Workbook) and import again; .xls and .csv are not read.' },
  'E-IMP-002': { title: 'No header row found', hint: 'The sheet needs a header row with at least the No and comment columns; see the details for what was found.' },
  'E-IMP-003': { title: 'Spreadsheet could not be read', hint: 'The file is damaged or uses a feature this reader does not know; see details.' },
  'E-STO-001': { title: 'Database error', hint: 'The local database could not be read or written; see details.' },
  'E-STO-002': { title: 'Database is newer than this program', hint: 'Update the program (git pull, npm install) before opening this data folder.' },
  'E-STO-003': { title: 'File could not be saved', hint: 'Choose a folder you can write to; the details hold the system message.' },
  'E-APP-400': { title: 'Request invalid', hint: 'A parameter is missing or wrong; see details.' },
  'E-APP-404': { title: 'Not found', hint: 'The requested item does not exist in the local database.' },
  'E-APP-409': { title: 'Already running', hint: 'The same operation is already running; wait for it to finish.' },
  'E-APP-500': { title: 'Unexpected error', hint: 'A program error; the trace reference finds its stack in Diagnostics.' },
} as const satisfies Record<string, ErrorSpec>;

export type ErrorCode = keyof typeof CATALOG;

export const isErrorCode = (value: unknown): value is ErrorCode =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(CATALOG, value);

/** What crosses the IPC boundary and what the UI shows. Never holds a secret. */
export interface ErrorView {
  readonly code: ErrorCode;
  readonly title: string;
  readonly hint: string;
  readonly detail: string;
  readonly context: Readonly<Record<string, unknown>>;
  readonly ref: string | null;
}

/** A failure with a catalogued code. `detail` and `context` must not contain secrets (they
 * are redacted again at the log boundary, but do not rely on that). */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly detail: string;
  readonly context: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, detail = '', context: Record<string, unknown> = {}, options?: { cause?: unknown }) {
    super(`${code} ${CATALOG[code].title}${detail ? `: ${detail}` : ''}`, options);
    this.name = 'AppError';
    this.code = code;
    this.detail = detail;
    this.context = context;
  }

  get spec(): ErrorSpec {
    return CATALOG[this.code];
  }

  view(ref: string | null): ErrorView {
    return { code: this.code, title: this.spec.title, hint: this.spec.hint, detail: this.detail, context: this.context, ref };
  }
}

/** Any thrown value as an AppError; unknown errors become E-APP-500 with their message. */
export const asAppError = (error: unknown): AppError => {
  if (error instanceof AppError) return error;
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return new AppError('E-APP-500', message, {}, { cause: error });
};
