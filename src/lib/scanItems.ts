// One camera read or typed block can name several items. Each line is graded on its own.
import { familyKey, mappedGradeId } from './grades';
import { isSure, rankItems, splitName, stripIgnoredWords, type CatalogIndex, type Dictionary, type ItemMatch } from './recognize';
import type { Product, RecognitionConfig } from './types';

export type ScanHit = {
  product: Product;
  /** The line this hit came from. */
  text: string;
  score: number;
  /** Grade the line assigned (a written grade, or a recognition entry). Null when it named none. */
  gradeId: string | null;
  learned?: boolean;
  /** True when only 1 item clearly matches; false when multiple types share Size & Labels. */
  sure?: boolean;
  /** Competing candidates for this line (useful when user wants to pick Type). */
  alternatives?: ItemMatch[];
};

const MIN_SCORE = 0.58;

function linesOf(blocks: string[]) {
  const out: string[] = [];
  for (const block of blocks) {
    for (const line of block.split(/\n+/)) {
      const text = line.trim();
      if (text.length >= 2) out.push(text);
    }
  }
  return [...new Set(out)].slice(0, 24);
}

function hitFor(
  text: string,
  products: Product[],
  dict: Dictionary,
  learned: Map<string, string>,
  options?: { config?: Partial<RecognitionConfig>; index?: CatalogIndex },
): ScanHit | null {
  const cleanedKey = text.trim().toLowerCase();
  const exact = options?.index
    ? options.index.byBarcode.get(cleanedKey.toUpperCase())
    : products.find((p) => p.is_active && p.barcode.trim().toLowerCase() === cleanedKey);
  const ranked = exact
    ? [{ product: exact, score: 1, learned: false as boolean | undefined }]
    : rankItems([text], products, dict, learned, 8, options);
  const best = ranked[0];
  if (!best || (!exact && !best.learned && best.score < MIN_SCORE)) return null;
  const processed = options?.config?.ignore_words?.length ? stripIgnoredWords(text, options.config.ignore_words) : text;
  const parts = exact ? null : splitName(processed, dict, true);
  const gradeId = !best.product.structured ? best.product.grade_id : parts ? mappedGradeId(parts, dict) : null;
  return {
    product: best.product,
    text,
    score: best.score,
    gradeId,
    learned: best.learned,
    sure: Boolean(exact || best.learned || isSure(ranked)),
    alternatives: ranked,
  };
}

/** Up to five different items in one scan, in the order their lines were read. */
export function identifyScanItems(
  blocks: string[],
  products: Product[],
  dict: Dictionary,
  learned: Map<string, string>,
  options?: { config?: Partial<RecognitionConfig>; index?: CatalogIndex },
): ScanHit[] {
  const hits: ScanHit[] = [];
  const seen = new Set<string>();
  const push = (hit: ScanHit | null) => {
    if (!hit || hits.length >= 5) return;
    const key = `${familyKey(hit.product)}|${hit.gradeId ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push(hit);
  };
  const lines = linesOf(blocks);
  for (const line of lines) push(hitFor(line, products, dict, learned, options));
  if (!hits.length) {
    const joined = blocks.map((b) => b.trim()).filter(Boolean).join('\n');
    const ranked = rankItems(blocks, products, dict, learned, 12, options);
    for (const match of ranked) {
      if (hits.length >= 5) break;
      const key = `${familyKey(match.product)}|${match.product.grade_id ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const rawLine = match.learned ? joined : lines[0] || joined;
      const processed = options?.config?.ignore_words?.length
        ? stripIgnoredWords(rawLine, options.config.ignore_words)
        : rawLine;
      const parts = splitName(processed, dict, true);
      hits.push({
        product: match.product,
        text: joined,
        score: match.score,
        gradeId: match.product.structured ? mappedGradeId(parts, dict) : match.product.grade_id,
        learned: match.learned,
        sure: Boolean(match.learned || isSure(ranked)),
        alternatives: ranked,
      });
    }
  }
  return hits;
}
