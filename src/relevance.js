// Ranks recorded decisions against a piece of work and flags possible contradictions. Pure functions.
import { termFrequencies, tokenize } from './text.js';

const ADOPTIONS = ['use', 'adopt', 'add', 'introduce', 'migrate', 'switch', 'implement', 'integrate', 'build', 'enable', 'allow', 'permit'];

export function decisionText(d) {
  return [d.title, d.statement, d.rationale, (d.tags || []).join(' ')].filter(Boolean).join(' ');
}

function idf(docs) {
  const df = new Map();
  for (const tf of docs) for (const term of tf.keys()) df.set(term, (df.get(term) || 0) + 1);
  const n = docs.length || 1;
  return (term) => Math.log(1 + n / (1 + (df.get(term) || 0)));
}

function cosine(a, b, weight) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [t, f] of a) {
    const w = f * weight(t);
    na += w * w;
    if (b.has(t)) dot += w * b.get(t) * weight(t);
  }
  for (const [t, f] of b) nb += (f * weight(t)) ** 2;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function overlap(a = [], b = []) {
  const set = new Set(a.map((x) => String(x).toLowerCase()));
  return [...new Set(b.map((x) => String(x).toLowerCase()))].filter((x) => set.has(x));
}

// A decision "bans" a term when a negation governs it. "not/won't/never" only ban
// through an adoption verb ("will not use Redis"); descriptive sentences like "Redis
// does not support backups" state a fact, not a rule. Inherently negative verbs
// (avoid, drop, ...) and "no/without" ban what follows them directly.
const DIRECT_NEGATIONS = ['no', 'without', 'avoid', 'drop', 'deprecate', 'remove', 'stop', 'ban'];
const VERB_NEGATIONS = ['not', "won't", 'never'];
// Auxiliaries before "not" mark a verbal negation ("does not support"); anything else
// ("use Postgres, not Redis") is a noun-phrase exclusion and bans directly.
const AUXILIARIES = ['do', 'does', 'did', 'is', 'are', 'was', 'were', 'will', 'would', 'can', 'could', 'should', 'shall', 'may', 'might', 'must', 'has', 'have', 'had'];

export function bannedTerms(statement) {
  const normalized = String(statement || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"');
  const banned = new Set();
  // Sentences are scanned on their own so a ban at the end of one cannot reach into the next.
  // A period only ends a sentence when whitespace or the end follows, so dotted names
  // like Node.js stay intact (the work tokenizer keeps them too).
  // Newlines end a sentence too: in Jira they are paragraph breaks, and without this
  // a ban at the end of one line spills onto the technology the next line adopts.
  // A line ending in a colon continues onto the next ("Do not use:\nRedis").
  const continued = normalized.replace(/:(\s*)\n+/g, ':$1');
  for (const sentence of continued.split(/[.!?;]+(?=\s|$)|\n+/)) {
    const words = sentence.replace(/[^a-z0-9+#.' -]+/g, ' ').split(/\s+/).filter(Boolean);
    words.forEach((w, i) => {
      const direct = DIRECT_NEGATIONS.includes(w);
      const needsVerb = VERB_NEGATIONS.includes(w);
      if (!direct && !needsVerb) return;
      const window = words.slice(i + 1, i + 5);
      if (needsVerb) {
        const afterAuxiliary = i > 0 && AUXILIARIES.includes(words[i - 1]);
        const hasAdoption = window.some((t) => ADOPTIONS.includes(t));
        // "won't" and "never" always negate a verb ("Redis won't support backups"
        // states a fact); only bare "not" can exclude a noun phrase ("Postgres, not Redis").
        if (w !== 'not' && !hasAdoption) return;
        if (afterAuxiliary && !hasAdoption) return;
        // "not just X" / "not only X" includes X rather than excluding it.
        if (['just', 'only'].includes(window[0])) return;
        if (w === 'not' && !afterAuxiliary && !hasAdoption && window.length && !tokenize(window[0]).length) return;
      }
      for (const next of tokenize(window.join(' '))) {
        if (!ADOPTIONS.includes(next)) banned.add(next);
      }
    });
  }
  return [...banned];
}

export function findConflict(decision, workText) {
  if (decision.status !== 'active') return null;
  // Bans live in the rationale as often as in the statement: "Postgres is the only
  // datastore" with "WHY: we will not use Redis" rules out Redis just as much.
  // Each part is scanned on its own so a negation near the end of one cannot ban
  // words that happen to open the other.
  const banned = [...new Set([...bannedTerms(decision.statement), ...bannedTerms(decision.rationale)])];
  if (!banned.length) return null;
  const words = tokenize(workText);
  const raw = String(workText || '').toLowerCase().split(/\s+/);
  const hits = banned.filter((t) => words.includes(t));
  if (!hits.length) return null;
  const adopting = raw.some((w) => ADOPTIONS.includes(w.replace(/[^a-z]/g, '')));
  const alsoNegated = hits.every((t) => bannedTerms(workText).includes(t));
  if (!adopting || alsoNegated) return null;
  return { terms: hits, reason: `This work mentions ${hits.map((h) => `"${h}"`).join(', ')}, which the decision rules out.` };
}

/**
 * work: { key, text, components[], labels[], linkedKeys[], parentKey, graphKeys[] }
 * Returns decisions with { score 0..100, reasons[], conflict } sorted by score, filtered by minScore.
 */
export function rankDecisions(work, decisions, { minScore = 12, limit = 10 } = {}) {
  const workTf = termFrequencies(work.text);
  const docs = decisions.map((d) => termFrequencies(decisionText(d)));
  const weight = idf([...docs, workTf]);
  const related = new Set([...(work.linkedKeys || []), work.parentKey].filter(Boolean));
  const graphKeys = new Set(work.graphKeys || []);

  const ranked = decisions.map((d, i) => {
    const reasons = [];
    let score = 0;
    const sim = cosine(workTf, docs[i], weight);
    if (sim > 0.04) {
      score += Math.min(55, Math.round(sim * 140));
      const shared = [...docs[i].keys()].filter((t) => workTf.has(t)).sort((x, y) => weight(y) - weight(x)).slice(0, 4);
      reasons.push(`Similar wording: ${shared.join(', ')}`);
    }
    const comps = overlap(work.components, d.components);
    if (comps.length) {
      score += 25;
      reasons.push(`Same component: ${comps.join(', ')}`);
    }
    const tags = overlap(work.labels, d.tags);
    if (tags.length) {
      score += 15;
      reasons.push(`Shared label: ${tags.join(', ')}`);
    }
    if (d.sourceIssueKey && d.sourceIssueKey === work.key) {
      score += 60;
      reasons.push('Decided on this issue');
    } else if (d.sourceIssueKey && related.has(d.sourceIssueKey)) {
      score += 35;
      reasons.push(`Decided on linked issue ${d.sourceIssueKey}`);
    } else if (d.sourceIssueKey && graphKeys.has(d.sourceIssueKey)) {
      score += 20;
      reasons.push(`Connected through Teamwork Graph (${d.sourceIssueKey})`);
    }
    if ((d.appliesTo || []).includes(work.key)) {
      score += 60;
      reasons.push('Explicitly linked to this issue');
    }
    const conflict = findConflict(d, work.text);
    if (conflict) score += 20;
    if (d.status === 'superseded') score = Math.round(score * 0.6);
    return { decision: d, score: Math.min(100, score), reasons, conflict };
  });

  // Contradictions are never cut by the limit: hiding one would read as "nothing conflicts".
  const kept = ranked.filter((r) => r.score >= minScore || r.conflict).sort((a, b) => b.score - a.score);
  return [...kept.filter((r) => r.conflict), ...kept.filter((r) => !r.conflict).slice(0, limit)].sort((a, b) => b.score - a.score);
}

export function searchDecisions(query, decisions, limit = 10) {
  if (!query || !String(query).trim()) return decisions.slice(0, limit).map((d) => ({ decision: d, score: 0, reasons: [] }));
  return rankDecisions({ key: null, text: query }, decisions, { minScore: 5, limit });
}
