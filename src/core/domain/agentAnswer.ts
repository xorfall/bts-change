/**
 * Reading what an agent decided about changes (pure).
 *
 * The agent is asked to write one JSON object per change, each on a line, as soon as it has
 * decided it:
 *
 *   {"change":12,"items":["AI-63"],"confidence":"high","why":"one sentence"}
 *
 * The text is read while it is still being written, so every complete object counts at once and
 * a half one is waited for. Models wrap the objects in prose, a code fence or a list, repeat
 * them, or bend them. So every object that starts with "change" is taken, the last one for a
 * change wins, and each is checked on its own: only an asked change, only its own candidates.
 * Anything else is refused with words that are sent back to the agent once.
 */

export const CONFIDENCES = ['high', 'medium', 'low'] as const;
export type Confidence = (typeof CONFIDENCES)[number];

export interface AgentQuestion {
  readonly change: number;
  /** Labels the answer may use: "AI-63". */
  readonly candidates: readonly string[];
}

export interface AgentAnswer {
  readonly change: number;
  /** Candidate labels; empty: the agent does not know. */
  readonly items: readonly string[];
  readonly confidence: Confidence;
  readonly why: string;
}

const MAX_WHY = 400;
const ANSWER_START = /\{\s*"change"\s*:/g;

/** The JSON object starting at `from`, or null when its braces never close. */
const objectAt = (text: string, from: number): string | null => {
  let depth = 0;
  let quoted = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(from, i + 1);
  }
  return null;
};

const objectsIn = (text: string): readonly unknown[] => [...text.matchAll(ANSWER_START)].flatMap((match) => {
  const source = objectAt(text, match.index);
  if (!source) return [];
  try {
    return [JSON.parse(source) as unknown];
  } catch {
    return []; // Not valid JSON: the change counts as not answered.
  }
});

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

export const readAgentAnswers = (text: string, questions: readonly AgentQuestion[]): { readonly answers: readonly AgentAnswer[]; readonly problems: readonly string[] } => {
  const raw = objectsIn(text);
  if (!raw.length) return { answers: [], problems: ['The reply held no JSON object with "change".'] };
  const asked = new Map(questions.map((q) => [q.change, q]));
  const answers = new Map<number, AgentAnswer>();
  const problems: string[] = [];
  for (const entry of raw) {
    const value = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const change = Number(value.change);
    const question = asked.get(change);
    if (!question) {
      problems.push(`Change ${String(value.change)} was not asked about.`);
      continue;
    }
    const named = (Array.isArray(value.items) ? value.items : []).map((item) => squash(String(item)).toUpperCase());
    const items = question.candidates.filter((c) => named.includes(squash(c).toUpperCase()));
    const foreign = named.filter((n) => !question.candidates.some((c) => squash(c).toUpperCase() === n));
    if (!Array.isArray(value.items) || foreign.length) {
      problems.push(`Change ${change}: ${foreign.length ? `${foreign.join(', ')} is not one of its candidates` : '"items" must be a list'} (candidates: ${question.candidates.join(', ')}).`);
      continue;
    }
    const why = squash(typeof value.why === 'string' ? value.why : '');
    answers.set(change, {
      change, items,
      // An unreadable confidence counts as the lowest: the user then looks at it.
      confidence: CONFIDENCES.find((c) => c === String(value.confidence).toLowerCase()) ?? 'low',
      why: why.length > MAX_WHY ? `${why.slice(0, MAX_WHY)}…` : why,
    });
  }
  const missing = questions.filter((q) => !answers.has(q.change)).map((q) => q.change);
  if (missing.length) problems.push(`No usable answer for: ${missing.join(', ')}.`);
  return { answers: [...answers.values()], problems };
};
