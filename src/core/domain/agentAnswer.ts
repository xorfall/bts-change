/**
 * Reading what an agent decided about changes (pure).
 *
 * The agent is asked to end with one JSON object:
 *
 *   {"answers":[{"change":12,"items":["AI-63"],"confidence":"high","why":"one sentence"}]}
 *
 * Models wrap it in prose or a code fence, repeat it, or bend it. So the last object that holds
 * "answers" is taken, and each answer is checked on its own: only an asked change, only its own
 * candidates. Anything else is refused with words that are sent back to the agent once.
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
const ANSWERS_START = /\{\s*"answers"\s*:/g;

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

const lastAnswers = (text: string): readonly unknown[] | null => {
  for (const match of [...text.matchAll(ANSWERS_START)].reverse()) {
    const source = objectAt(text, match.index);
    if (!source) continue;
    try {
      const { answers } = JSON.parse(source) as { answers: unknown };
      if (Array.isArray(answers)) return answers;
    } catch {
      // Not valid JSON: an earlier object may be.
      continue;
    }
  }
  return null;
};

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

export const readAgentAnswers = (text: string, questions: readonly AgentQuestion[]): { readonly answers: readonly AgentAnswer[]; readonly problems: readonly string[] } => {
  const raw = lastAnswers(text);
  if (!raw) return { answers: [], problems: ['The reply held no JSON object with "answers".'] };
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
