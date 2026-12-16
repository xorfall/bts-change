/**
 * Ranking commits that may belong to a finding the tracker links no commit to (pure).
 *
 * Every rule adds or removes points and says why in words, so the user sees what a rank is
 * made of and decides. Nothing is linked by itself: the user links a candidate by pressing.
 *
 * Rules (points):
 *   the finding's key in the message ............................ +100
 *   an item number of the finding next to its prefix (AI-12) ...... +40 each, at most +80
 *   the document type as a word in the message ................... +15
 *   it changed a document of the finding's type ................... +30
 *   its author is the finding's assignee or reporter .............. +15
 *   made while the finding was open (created .. updated + grace) .. +10, else -20
 *   already linked to another finding ............................. -25
 *   a merge commit ................................................ -30
 */

import type { Commit } from './models.ts';

export const CANDIDATE_GRACE_DAYS = 14;

export interface CandidateFinding {
  readonly key: string;
  readonly docType: string | null;
  readonly items: readonly number[];
  readonly itemPrefix: string;
  readonly created: string | null;
  readonly updated: string | null;
  readonly people: readonly string[];
}

export interface CandidateReason {
  readonly points: number;
  readonly words: string;
}

export interface RankedCommit {
  readonly commit: Commit;
  readonly score: number;
  readonly reasons: readonly CandidateReason[];
  /** Other findings this commit is already linked to. */
  readonly linkedTo: readonly string[];
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const rankCandidate = (
  commit: Commit,
  finding: CandidateFinding,
  options: { touchesDocument: boolean; linkedTo: readonly string[] },
): RankedCommit => {
  const reasons: CandidateReason[] = [];
  const message = commit.message;
  if (new RegExp(`(^|[^A-Z0-9])${escape(finding.key)}(?![0-9])`, 'i').test(message)) reasons.push({ points: 100, words: `Message names ${finding.key}` });
  const prefix = finding.itemPrefix.trim();
  let itemPoints = 0;
  for (const no of finding.items) {
    const pattern = prefix ? `${escape(prefix)}\\s*${no}(?![0-9])` : `(^|[^0-9])${no}(?![0-9])`;
    if (itemPoints < 80 && new RegExp(pattern, 'i').test(message)) {
      itemPoints += 40;
      reasons.push({ points: 40, words: `Message names ${prefix}${no}` });
    }
  }
  if (finding.docType && new RegExp(`(^|[^A-Za-z0-9])${escape(finding.docType)}(?![A-Za-z0-9])`, 'i').test(message)) {
    reasons.push({ points: 15, words: `Message names ${finding.docType}` });
  }
  if (options.touchesDocument) reasons.push({ points: 30, words: `Changed a ${finding.docType ?? ''} document`.replace('a  document', 'a document') });
  const author = commit.author?.trim().toLowerCase();
  if (author && finding.people.some((p) => p.trim().toLowerCase() === author)) reasons.push({ points: 15, words: `Author is ${commit.author}, who works on the finding` });
  if (finding.created) {
    const time = Date.parse(commit.timestamp);
    const start = Date.parse(finding.created);
    const end = finding.updated ? Date.parse(finding.updated) + CANDIDATE_GRACE_DAYS * 86_400_000 : Number.POSITIVE_INFINITY;
    if (Number.isFinite(time) && Number.isFinite(start)) {
      if (time >= start && time <= end) reasons.push({ points: 10, words: 'Made while the finding was open' });
      else reasons.push({ points: -20, words: time < start ? 'Made before the finding was created' : 'Made long after the finding was last updated' });
    }
  }
  if (options.linkedTo.length) reasons.push({ points: -25, words: `Already linked to ${options.linkedTo.join(', ')}` });
  if (commit.merge) reasons.push({ points: -30, words: 'A merge commit' });
  return { commit, score: reasons.reduce((n, r) => n + r.points, 0), reasons, linkedTo: options.linkedTo };
};

/** Best first; equal scores newest first. Candidates with no positive reason are dropped. */
export const rankCandidates = (ranked: readonly RankedCommit[], limit = 50): RankedCommit[] => ranked
  .filter((r) => r.reasons.some((reason) => reason.points > 0 && !reason.words.startsWith('Made while')))
  .sort((a, b) => b.score - a.score || b.commit.timestamp.localeCompare(a.commit.timestamp))
  .slice(0, limit);
