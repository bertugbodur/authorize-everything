import type { Recipe } from "./schema.js";

/**
 * Local operation search (handoff §8 problem 7): BM25 over id, summary, path and parameter names,
 * plus prefix matching for typos-by-truncation ("insight" finds "insights"). No embeddings, no network.
 */

type Operation = Recipe["operations"][number];

export interface SearchHit {
  id: string;
  summary: string;
  method: string;
  write: boolean;
  path: string;
}

const K1 = 1.2;
const B = 0.75;
export const MAX_HITS = 15;

export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9\u00c0-\u024f]+/)
    .filter((t) => t.length > 0);
}

export function summaryOf(op: Operation): string {
  return op.summary_en ?? op.summary_tr ?? `${op.method} ${op.path}`;
}

function docText(op: Operation): string {
  return [op.id, op.id, summaryOf(op), op.summary_tr ?? "", op.path, ...(op.parameters ?? []).map((p) => p.name)].join(" ");
}

export class OperationIndex {
  private readonly docs: { op: Operation; tf: Map<string, number>; len: number }[];
  private readonly df = new Map<string, number>();
  private readonly avgLen: number;

  constructor(private readonly recipe: Recipe) {
    this.docs = recipe.operations.map((op) => {
      const tokens = tokenize(docText(op));
      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      return { op, tf, len: tokens.length };
    });
    this.avgLen = this.docs.reduce((n, d) => n + d.len, 0) / Math.max(1, this.docs.length);
  }

  search(query: string, limit = MAX_HITS): SearchHit[] {
    const qTokens = [...new Set(tokenize(query))];
    const N = this.docs.length;
    const scored: { op: Operation; score: number }[] = [];
    for (const d of this.docs) {
      let score = 0;
      for (const q of qTokens) {
        // exact term, else terms that start with the query token (or the other way round) at half weight
        const exact = d.tf.get(q);
        let tf = exact ?? 0;
        let weight = 1;
        let df = this.df.get(q) ?? 0;
        if (!exact && q.length >= 3) {
          for (const [term, n] of d.tf) {
            if (term.startsWith(q) || (term.length >= 3 && q.startsWith(term))) {
              tf += n;
              df = Math.max(df, this.df.get(term) ?? 1);
            }
          }
          weight = 0.5;
        }
        if (tf === 0) continue;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        score += weight * idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * d.len) / this.avgLen)));
      }
      if (score > 0) scored.push({ op: d.op, score });
    }
    scored.sort((a, b) => b.score - a.score || a.op.id.localeCompare(b.op.id));
    return scored.slice(0, Math.min(limit, MAX_HITS)).map(({ op }) => ({
      id: op.id,
      summary: summaryOf(op),
      method: op.method,
      write: isWrite(op),
      path: op.path,
    }));
  }
}

export function isWrite(op: Operation): boolean {
  return op.write === true;
}

const cache = new WeakMap<Recipe, OperationIndex>();
export function indexFor(recipe: Recipe): OperationIndex {
  let idx = cache.get(recipe);
  if (!idx) cache.set(recipe, (idx = new OperationIndex(recipe)));
  return idx;
}
