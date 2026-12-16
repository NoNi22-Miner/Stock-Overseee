import { familyKey } from './grades';
import { allowsDecimals } from './recognize';
import type { MovementKind, Product } from './types';

export type ScanLayer = 1 | 2 | 3 | 4;

export type CartAlternative = {
  product: Product;
  score: number;
};

export type CartLine = {
  key: string;
  product: Product;
  gradeId: string | null;
  qty: string;
  alternatives?: CartAlternative[];
  sourceText?: string;
  error?: string;
};

export type ValidatedCartJob = {
  line: CartLine;
  qty: number;
  have: number;
  after: number;
  missing: number;
};

export function cartLineIdentity(product: Product, gradeId: string | null): string {
  return `${familyKey(product)}|${gradeId ?? 'none'}`;
}

export function sanitizeDocTypeCode(raw: string | null | undefined): string {
  return (raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 12);
}

/**
 * Adds a single chosen item to the scan cart.
 * If the exact item+grade is already present and wasn't entered manually yet, bumps qty by 1
 * when it starts from an integer count so repeat barcode/tap scans feel effortless.
 */
export function addCartLine(
  current: CartLine[],
  input: {
    product: Product;
    gradeId: string | null;
    qty?: string;
    alternatives?: CartAlternative[];
    sourceText?: string;
  },
  maxLines = 25,
): { next: CartLine[]; added: boolean; duplicate: boolean } {
  const id = cartLineIdentity(input.product, input.gradeId);
  const existingIdx = current.findIndex((c) => cartLineIdentity(c.product, c.gradeId) === id);
  if (existingIdx >= 0) {
    return { next: current, added: false, duplicate: true };
  }
  if (current.length >= maxLines) {
    return { next: current, added: false, duplicate: false };
  }
  const nextLine: CartLine = {
    key: `${id}|${Date.now()}|${current.length}`,
    product: input.product,
    gradeId: input.gradeId,
    qty: input.qty ?? '1',
    alternatives: input.alternatives,
    sourceText: input.sourceText,
  };
  return { next: [...current, nextLine], added: true, duplicate: false };
}

/**
 * Merges multi-line camera OCR hits into the cart cleanly without duplicating existing lines.
 */
export function mergeOcrHitsToCart(
  current: CartLine[],
  hits: { product: Product; gradeId: string | null; alternatives?: CartAlternative[] }[],
  replace: boolean,
  maxLines = 25,
): CartLine[] {
  const base = replace ? [] : [...current];
  const seen = new Set(base.map((c) => cartLineIdentity(c.product, c.gradeId)));
  const defaultQty = hits.length === 1 ? '1' : '';
  for (const h of hits) {
    const id = cartLineIdentity(h.product, h.gradeId);
    if (seen.has(id) || base.length >= maxLines) continue;
    seen.add(id);
    base.push({
      key: `${id}|ocr|${base.length}`,
      product: h.product,
      gradeId: h.gradeId,
      qty: defaultQty,
      alternatives: h.alternatives,
    });
  }
  return base;
}

/**
 * Validates cart quantities before advancing from Layer 2 (List & Qty) to Layer 3 (Doc Data)
 * and computing live Consolidation shortage previews for Layer 4 (Summary).
 */
export function validateCartLines(opts: {
  lines: CartLine[];
  mode: MovementKind;
  online: boolean;
  fromId: string | null;
  toId: string | null;
  getStock: (product: Product, gradeId: string | null, locId: string | null) => number;
  getName: (line: CartLine) => string;
}): {
  jobs: ValidatedCartJob[];
  lineErrors: Map<string, string>;
  bannerError: string | null;
} {
  const { lines, mode, online, fromId, toId, getStock, getName } = opts;
  const lineErrors = new Map<string, string>();
  const jobs: ValidatedCartJob[] = [];

  if (!lines.length) {
    return { jobs, lineErrors, bannerError: 'Scan or add at least 1 item first.' };
  }

  const isAdjust = mode === 'ADJUST';
  const usesFrom = mode === 'OUT' || mode === 'TRANSFER' || isAdjust;
  const usesTo = mode === 'IN' || mode === 'TRANSFER';

  if (usesFrom && !fromId) {
    return { jobs, lineErrors, bannerError: 'Pick a source / count location first.' };
  }
  if (usesTo && !toId) {
    return { jobs, lineErrors, bannerError: 'Pick a destination location first.' };
  }
  if (mode === 'TRANSFER' && fromId === toId) {
    return { jobs, lineErrors, bannerError: 'Source and destination locations must differ.' };
  }
  if (isAdjust) {
    if (!online) {
      return { jobs, lineErrors, bannerError: 'Stock Count (Adjust) requires internet connection.' };
    }
    if (lines.length > 1) {
      return { jobs, lineErrors, bannerError: 'Keep only 1 item in the list for Stock Count (Adjust).' };
    }
  }

  for (const line of lines) {
    const raw = line.qty.trim();
    const n = Number(raw.replace(',', '.'));
    const label = getName(line);

    if (isAdjust) {
      if (raw === '' || Number.isNaN(n) || n < 0) {
        lineErrors.set(line.key, 'Enter counted quantity (0 or more).');
        continue;
      }
      if (!allowsDecimals(line.product.unit) && !Number.isInteger(n)) {
        lineErrors.set(line.key, `${line.product.unit} must be a whole number (only KG takes decimals).`);
        continue;
      }
      const have = getStock(line.product, line.gradeId, fromId);
      if (n === have) {
        lineErrors.set(line.key, `Count is already ${have} ${line.product.unit}.`);
        continue;
      }
      jobs.push({ line, qty: n, have, after: n, missing: 0 });
      continue;
    }

    if (raw === '' && lines.length > 1) {
      // Allow skipping blank extra OCR lines only when another line has > 0 qty
      continue;
    }
    if (Number.isNaN(n) || !(n > 0)) {
      lineErrors.set(line.key, `${label}: enter a quantity above 0.`);
      continue;
    }
    if (!allowsDecimals(line.product.unit) && !Number.isInteger(n)) {
      lineErrors.set(line.key, `${line.product.unit} must be a whole number (only KG takes decimals).`);
      continue;
    }

    const stockLocId = mode === 'IN' ? toId : fromId;
    const have = getStock(line.product, line.gradeId, stockLocId);
    if (mode === 'IN') {
      jobs.push({ line, qty: n, have, after: have + n, missing: 0 });
    } else {
      const deducted = Math.min(have, n);
      const missing = Math.max(0, n - have);
      jobs.push({ line, qty: n, have, after: Math.max(0, have - deducted), missing });
    }
  }

  if (lineErrors.size > 0) {
    const firstErr = [...lineErrors.values()][0];
    return { jobs, lineErrors, bannerError: firstErr };
  }
  if (!jobs.length) {
    return { jobs, lineErrors, bannerError: 'Enter a quantity above 0 on at least one item.' };
  }
  return { jobs, lineErrors, bannerError: null };
}
