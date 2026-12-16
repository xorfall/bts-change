/**
 * Formatting for the screen. One place, so every screen says a time, a commit or a count the
 * same way (UX-18: one fact, one form).
 */

/** "16 Dec 12:40" this year, "16 Dec 2025" otherwise; local time. */
export const dateTime = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const day = date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
  if (date.getFullYear() !== now.getFullYear()) return day;
  return `${day} ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
};

/** Full local timestamp with seconds, for Diagnostics. */
export const stamp = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
};

/** "3 min ago", "2 h ago", or the date. */
export const ago = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return iso;
  if (ms < 60_000) return 'just now';
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} h ago`;
  return dateTime(iso);
};

export const shortSha = (sha: string | null | undefined): string => (sha ? sha.slice(0, 8) : '');

export const plural = (n: number, word: string, many = `${word}s`): string => `${n} ${n === 1 ? word : many}`;

/** "AI-12, 13" from [12, 13]. */
export const itemsText = (items: readonly number[], prefix = 'AI-'): string => (items.length ? `${prefix}${items.join(', ')}` : '');

/** Keeps the start and the file name of a long path: "docs/very/…/File.docx". */
export const middle = (text: string, max = 48): string => {
  if (text.length <= max) return text;
  const name = text.split('/').pop() ?? text;
  if (name.length >= max - 4) return `…${name.slice(-(max - 1))}`;
  const head = max - name.length - 2;
  return `${text.slice(0, head)}…/${name}`;
};

export const bytes = (n: number): string => (n < 1024 ? `${n} B` : n < 1_048_576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1_048_576).toFixed(1)} MB`);

export const duration = (ms: number | null | undefined): string => {
  if (ms === null || ms === undefined) return '';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
};

export const firstLine = (text: string): string => text.split('\n')[0] ?? '';

export const seconds = (s: number | null): string => {
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
};
