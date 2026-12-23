import { familyKey } from './grades';
import {
  allowsDecimals,
  buildName,
  cleanText,
  findCategory,
  findTerm,
  patternText,
  UNITS,
  type Dictionary,
} from './recognize';
import type { RecognitionData } from './recognition';
import type {
  BulkAliasInput,
  BulkCategoryInput,
  BulkProductUpdateInput,
  BulkTermInput,
  LabelBulkOp,
  Location,
  Product,
  SizeBox,
  StockRow,
  TermKind,
} from './types';
import { writeMultiSheetXlsx, type XlsxSheetSpec } from './xlsx';

export type WeightLike = {
  weight_kg?: number | null;
  unit?: string | null;
};

/**
 * Standard theoretical weight in KG per 1 item unit:
 * `COALESCE(weight_kg, CASE WHEN UPPER(unit) = 'KG' THEN 1 ELSE 0 END)`.
 */
export function effectiveUnitWeightKg(item: WeightLike): number {
  const raw = item.weight_kg;
  if (raw != null && Number.isFinite(Number(raw)) && Number(raw) >= 0) {
    return Number(raw);
  }
  return item.unit?.trim().toUpperCase() === 'KG' ? 1 : 0;
}

/** Total weight in KG: `qty * effectiveUnitWeightKg(item)`. */
export function totalWeightKg(qty: number, item: WeightLike): number {
  const q = Number(qty);
  if (!Number.isFinite(q)) return 0;
  return q * effectiveUnitWeightKg(item);
}

/** True when a non-KG SKU still has no theoretical weight recorded. */
export function isMissingWeight(item: WeightLike): boolean {
  if (item.unit?.trim().toUpperCase() === 'KG') return false;
  return item.weight_kg == null;
}

export function formatWeightKg(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(Number(n))) return '';
  const rounded = Math.round(Number(n) * 10000) / 10000;
  return Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

export function formatPlainNum(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(Number(n))) return '';
  const v = Number(n);
  return Number.isInteger(v) ? String(v) : v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

export function parseOptionalNonNegNumber(raw: string): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim().replace(',', '.');
  if (!trimmed) return { ok: true, value: null };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, error: 'Enter 0 or a positive number' };
  }
  return { ok: true, value: n };
}

/** Live canonical product name preview matching Postgres `private.product_name`. */
export function previewUpdatedProductName(
  product: Product,
  patch: Partial<Pick<Product, 'category_id' | 'grade_id' | 'label_ids' | 'brand_id' | 'mark_ids' | 'size' | 'name'>>,
  dict: Dictionary,
): string {
  if (!product.structured) return patch.name ?? product.name;
  return (
    buildName(
      {
        category_id: patch.category_id !== undefined ? patch.category_id : product.category_id,
        grade_id: patch.grade_id !== undefined ? patch.grade_id : product.grade_id,
        label_ids: patch.label_ids !== undefined ? patch.label_ids : (product.label_ids ?? []),
        brand_id: patch.brand_id !== undefined ? patch.brand_id : product.brand_id,
        mark_ids: patch.mark_ids !== undefined ? patch.mark_ids : (product.mark_ids ?? []),
        size: patch.size !== undefined ? patch.size : (product.size ?? []),
      },
      dict,
    ) || product.name
  );
}

/**
 * Computes resulting ordered label IDs for bulk add / remove / replace while enforcing
 * the hard limit of 3 labels per SKU.
 */
export function applyBulkLabelOp(
  currentIds: string[],
  targetIds: string[],
  op: LabelBulkOp,
): { nextIds: string[]; overflow: boolean; changed: boolean } {
  const dedup = (arr: string[]) => {
    const out: string[] = [];
    for (const id of arr) {
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  };
  const prev = dedup(currentIds);
  const targets = dedup(targetIds);

  let next: string[];
  if (op === 'replace') {
    next = targets;
  } else if (op === 'add') {
    next = [...prev];
    for (const id of targets) {
      if (!next.includes(id)) next.push(id);
    }
  } else {
    const removeSet = new Set(targets);
    next = prev.filter((id) => !removeSet.has(id));
  }

  const changed = next.length !== prev.length || next.some((id, idx) => id !== prev[idx]);
  return {
    nextIds: next,
    overflow: next.length > 3,
    changed,
  };
}

/** Returns IDs of all structured products in the same familyKey (all grades: None / A / B / C). */
export function familySiblingIds(product: Product, allProducts: Product[]): string[] {
  if (!product.structured) return [product.id];
  const fk = familyKey(product);
  return allProducts.filter((p) => p.structured && familyKey(p) === fk).map((p) => p.id);
}

// Human-Readable Excel Headers & Guide Tab (Zero UUIDs!) ---------------------------------------

export const CATALOG_EDITOR_HEADERS = [
  'Code',
  'Item Name',
  'Category',
  'Grade',
  'Label 1',
  'Label 2',
  'Label 3',
  'Size 1',
  'Size 2',
  'Size 3',
  'Size 4',
  'Size 5',
  'Brand',
  'Mark',
  'Unit',
  'Weight / Unit (KG)',
  'Total Stock',
  'Total Weight (KG)',
  'Min Stock',
  'Active',
] as const;

export const HOW_TO_READ_EDIT_HEADERS = ['Sheet / Column', 'Editable?', 'Rule & Purpose'] as const;

export const HOW_TO_READ_EDIT_ROWS: string[][] = [
  [...HOW_TO_READ_EDIT_HEADERS],
  ['Code', 'Match Key (Keep)', 'Unique SKU / barcode used to match your rows cleanly without creating duplicates or exporting UUIDs.'],
  ['Item Name', 'Auto-Calculated (Structured)', 'Automatically rebuilt from Category + Grade + Label 1-3 + Size 1-5 + Brand + Mark for structured items.'],
  ['Category / Grade / Brand / Mark', 'Editable (Use Recognition Names)', 'Use exact Recognition Table names (e.g. PLAT BESI, B, KP, NS). Blank Grade leaves current grade untouched or standard.'],
  ['Label 1 / Label 2 / Label 3', 'Editable (Max 3 Labels)', 'Up to 3 labels per SKU (e.g. SS400). Leave extra label columns blank. Adding a 4th label is flagged cleanly.'],
  ['Size 1 .. Size 5', 'Editable', 'Up to 5 size boxes matching the category pattern (e.g. 10mm | 4\' | 8\').'],
  ['Unit', 'Editable', 'Counting unit (Pcs, Btg, Lembar, Box, Meter, Set, Roll, KG). Only KG allows fractional quantities.'],
  ['Weight / Unit (KG)', 'Editable (Numeric KG)', 'Theoretical weight in KG for 1 item unit (e.g. 1 Lembar = 62.8 kg). Used everywhere to calculate stock tonnage.'],
  ['Total Stock', 'Auto-Calculated (Read-Only Here)', 'Current sum across locations. To change live stock counts, use Stock Opname / Count so an audited ADJUST movement is logged.'],
  ['Total Weight (KG)', 'Auto-Calculated', 'Formula: Qty * COALESCE(Weight / Unit (KG), 1 if Unit = KG else 0).'],
  ['Min Stock', 'Editable (>= 0)', 'Low-stock alert threshold in item units.'],
  ['Active', 'Editable (YES / NO)', 'YES = shown in active catalog; NO = archived without deleting history.'],
  ['Stock Opname -> Qty & Location', 'Editable (Audited ADJUST)', 'Match by Code or Name; creates audited ADJUST movements and automatically tags "Updated with WEB" when saved from Desktop Web.'],
];

export function howToReadEditSheetSpec(): XlsxSheetSpec {
  return {
    name: 'How To Read & Edit',
    rows: HOW_TO_READ_EDIT_ROWS,
    freezeHeader: true,
    autoFilter: false,
  };
}

export function buildEditableCatalogSheet(
  products: Product[],
  stockByProdId: Map<string, number>,
  dict: Dictionary,
  sheetName = 'Catalog',
): XlsxSheetSpec {
  const termName = (id: string | null) => (id ? (dict.termById.get(id)?.name ?? '') : '');
  const sorted = [...products].sort((a, b) => a.name.localeCompare(b.name));
  const rows: string[][] = [[...CATALOG_EDITOR_HEADERS]];

  for (const p of sorted) {
    const catName = p.category_id ? (dict.categoryById.get(p.category_id)?.name ?? '') : '';
    const grade = termName(p.grade_id);
    const labels = (p.label_ids ?? []).map(termName).filter(Boolean);
    const size = p.size ?? [];
    const brand = termName(p.brand_id);
    const marks = (p.mark_ids ?? []).map(termName).filter(Boolean).join(' ');
    const qty = stockByProdId.get(p.id) ?? 0;
    const totalW = totalWeightKg(qty, p);
    const hasWeight = p.weight_kg != null || p.unit.trim().toUpperCase() === 'KG';

    rows.push([
      p.barcode || '',
      p.name,
      catName,
      grade,
      labels[0] ?? '',
      labels[1] ?? '',
      labels[2] ?? '',
      size[0] ?? '',
      size[1] ?? '',
      size[2] ?? '',
      size[3] ?? '',
      size[4] ?? '',
      brand,
      marks,
      p.unit,
      p.weight_kg != null ? formatWeightKg(p.weight_kg) : '',
      formatPlainNum(qty),
      hasWeight ? formatWeightKg(totalW) : '',
      formatPlainNum(Number(p.min_stock ?? 0)),
      p.is_active ? 'YES' : 'NO',
    ]);
  }

  return {
    name: sheetName,
    rows,
    numericCols: [15, 16, 17, 18],
    freezeHeader: true,
    autoFilter: true,
  };
}

export function buildEditableCatalogWorkbook(
  products: Product[],
  stockByProdId: Map<string, number>,
  dict: Dictionary,
): Uint8Array {
  return writeMultiSheetXlsx([
    buildEditableCatalogSheet(products, stockByProdId, dict),
    howToReadEditSheetSpec(),
  ]);
}

export function buildUpdateTemplateWorkbook(
  products: Product[],
  stockByProdId: Map<string, number>,
  dict: Dictionary,
  prefill: boolean,
): Uint8Array {
  if (prefill) {
    return buildEditableCatalogWorkbook(products, stockByProdId, dict);
  }
  const sample: string[] = [
    '',
    "PLAT BESI B · SS400 · 10mm × 4' × 8' · KP",
    'PLAT BESI',
    'B',
    'SS400',
    '',
    '',
    '10mm',
    "4'",
    "8'",
    '',
    '',
    'KP',
    '',
    'Lembar',
    '62.8',
    '',
    '',
    '5',
    'YES',
  ];
  return writeMultiSheetXlsx([
    {
      name: 'Catalog',
      rows: [[...CATALOG_EDITOR_HEADERS], sample],
      numericCols: [15, 16, 17, 18],
      freezeHeader: true,
      autoFilter: true,
    },
    howToReadEditSheetSpec(),
  ]);
}

export function buildOpnameTemplateWorkbook(
  products: Product[],
  stockRows: StockRow[],
  locations: Location[],
  dict: Dictionary,
  opts: { prefill: boolean; locationId?: string | null },
): Uint8Array {
  const termName = (id: string | null) => (id ? (dict.termById.get(id)?.name ?? '') : '');
  const stockByLocProd = new Map<string, StockRow>();
  for (const s of stockRows) stockByLocProd.set(`${s.location_id}|${s.product_id}`, s);

  const header = [
    'Code',
    'Name',
    'Label 1',
    'Label 2',
    'Label 3',
    'Unit',
    'Weight / Unit (KG)',
    'Qty',
    'Total Weight (KG)',
    'Location',
    'Note',
    'Min Stock',
    'Active',
  ];

  const rows: string[][] = [header];
  if (!opts.prefill) {
    rows.push(['', "PLAT BESI B · SS400 · 10mm × 4' × 8' · KP", 'SS400', '', '', 'Lembar', '62.8', '12', '753.6', 'WRH', 'Stock opname', '5', 'YES']);
  } else {
    const locs = opts.locationId
      ? locations.filter((l) => l.id === opts.locationId)
      : locations.filter((l) => l.is_active);
    const activeProds = [...products].filter((p) => p.is_active).sort((a, b) => a.name.localeCompare(b.name));
    for (const loc of locs) {
      for (const p of activeProds) {
        const s = stockByLocProd.get(`${loc.id}|${p.id}`);
        const qty = s?.qty ?? 0;
        const labels = (p.label_ids ?? []).map(termName).filter(Boolean);
        const hasWeight = p.weight_kg != null || p.unit.trim().toUpperCase() === 'KG';
        rows.push([
          p.barcode || '',
          p.name,
          labels[0] ?? '',
          labels[1] ?? '',
          labels[2] ?? '',
          p.unit,
          p.weight_kg != null ? formatWeightKg(p.weight_kg) : '',
          formatPlainNum(qty),
          hasWeight ? formatWeightKg(totalWeightKg(qty, p)) : '',
          loc.code,
          'Stock Opname',
          formatPlainNum(p.min_stock),
          p.is_active ? 'YES' : 'NO',
        ]);
      }
    }
  }

  return writeMultiSheetXlsx([
    {
      name: 'Catalog Opname',
      rows,
      numericCols: [6, 7, 8, 11],
      freezeHeader: true,
      autoFilter: true,
    },
    howToReadEditSheetSpec(),
  ]);
}

export function buildRecognitionWorkbook(data: RecognitionData, products: Product[]): Uint8Array {
  const termById = new Map(data.terms.map((t) => [t.id, t]));
  const prodById = new Map(products.map((p) => [p.id, p]));

  const catRows: string[][] = [['Category Name', 'Aliases (comma)', 'Default Unit', 'Size Pattern', 'Assign Grade']];
  for (const c of [...data.categories].sort((a, b) => a.name.localeCompare(b.name))) {
    catRows.push([
      c.name,
      (c.aliases ?? []).join(', '),
      c.default_unit,
      patternText(c.size_pattern ?? []),
      c.target_grade_id ? (termById.get(c.target_grade_id)?.name ?? '') : '',
    ]);
  }

  const termRows: string[][] = [['Kind (grade|label|brand|mark)', 'Term Name', 'Aliases (comma)', 'Meaning', 'Assign Grade']];
  for (const t of [...data.terms].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))) {
    termRows.push([
      t.kind,
      t.name,
      (t.aliases ?? []).join(', '),
      t.meaning ?? '',
      t.target_grade_id ? (termById.get(t.target_grade_id)?.name ?? '') : '',
    ]);
  }

  const aliasRows: string[][] = [['OCR / Paper Spelling', 'Mapped Item Code', 'Mapped Item Name']];
  for (const [spelling, prodId] of [...data.spellings].sort((a, b) => a[0].localeCompare(b[0]))) {
    const p = prodById.get(prodId);
    aliasRows.push([spelling, p?.barcode ?? '', p?.name ?? '']);
  }

  return writeMultiSheetXlsx([
    { name: 'Categories', rows: catRows, freezeHeader: true, autoFilter: true },
    { name: 'Terms', rows: termRows, freezeHeader: true, autoFilter: true },
    { name: 'OCR Aliases', rows: aliasRows, freezeHeader: true, autoFilter: true },
    howToReadEditSheetSpec(),
  ]);
}

// Excel / Google Sheets Paste & Spreadsheet Parsing ---------------------------------------------

/** Parses tab-separated clipboard paste from Excel/Sheets OR comma/semicolon CSV cleanly. */
export function parseTabularText(raw: string): string[][] {
  const clean = raw.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) return [];

  const first = lines[0];
  const hasTabs = first.includes('\t');
  const sep = hasTabs ? '\t' : first.split(';').length > first.split(',').length ? ';' : ',';

  return lines.map((line) => {
    const out: string[] = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') {
          quoted = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        quoted = true;
      } else if (ch === sep) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  });
}

// Guided Catalog Update Diffing (Update Labels, Weights & Metadata Without Duplicate SKUs) -------

export type GuidedCatalogStatus = 'update' | 'same' | 'exceeds_labels' | 'not_found' | 'problem';

export type GuidedCatalogDiffRow = {
  row: number;
  source: string;
  status: GuidedCatalogStatus;
  productId?: string;
  code: string;
  itemName: string;
  changes: string[];
  beforeText: string;
  afterText: string;
  patch?: BulkProductUpdateInput;
  problem?: string;
};

export type GuidedCatalogCheck = {
  rows: GuidedCatalogDiffRow[];
  updates: BulkProductUpdateInput[];
};

const WEIGHT_COL_NAMES = [
  'weight / unit (kg)',
  'weight/unit (kg)',
  'weight (kg)',
  'weight_kg',
  'weight',
  'berat (kg)',
  'berat',
];

function parseBoolYesNo(raw: string): boolean | null {
  const u = raw.trim().toUpperCase();
  if (!u) return null;
  if (['YES', 'Y', 'TRUE', '1', 'ACTIVE', 'AKTIF'].includes(u)) return true;
  if (['NO', 'N', 'FALSE', '0', 'INACTIVE', 'ARCHIVED', 'NONAKTIF'].includes(u)) return false;
  return null;
}

export function parseGuidedCatalogUpdates(
  sheet: string[][],
  products: Product[],
  dict: Dictionary,
): GuidedCatalogCheck {
  const rows = sheet.map((r) => r.map((c) => (c ?? '').toString().trim()));
  const firstIdx = rows.findIndex((r) => r.some(Boolean));
  if (firstIdx < 0) return { rows: [], updates: [] };

  const header = rows[firstIdx].map((h) => h.toLowerCase());
  const col = (name: string) => header.indexOf(name.toLowerCase());
  const findCol = (names: string[]) => names.map((n) => col(n)).find((i) => i >= 0) ?? -1;

  const codeCol = findCol(['code', 'barcode', 'kode', 'sku', 'item code']);
  const nameCol = findCol(['item name', 'name', 'item', 'nama', 'nama barang']);
  const catCol = col('category');
  const gradeCol = col('grade');
  const labelCols = [col('label 1'), col('label 2'), col('label 3'), col('label 4'), col('label')].filter((i) => i >= 0);
  const labelsListCol = col('labels');
  const sizeCols = [col('size 1'), col('size 2'), col('size 3'), col('size 4'), col('size 5')].filter((i) => i >= 0);
  const brandCol = col('brand');
  const markCol = col('mark');
  const unitCol = col('unit');
  const weightCol = findCol(WEIGHT_COL_NAMES);
  const minCol = findCol(['min stock', 'min_stock', 'min']);
  const activeCol = col('active');

  const ordered = [...products].sort((a, b) => Number(b.is_active) - Number(a.is_active));
  const byCode = new Map<string, Product>();
  const byName = new Map<string, Product>();
  for (const p of ordered) {
    const b = p.barcode?.trim().toUpperCase();
    if (b && !byCode.has(b)) byCode.set(b, p);
    const n = cleanText(p.name);
    if (n && !byName.has(n)) byName.set(n, p);
  }

  const termName = (id: string | null) => (id ? (dict.termById.get(id)?.name ?? '') : '');
  const get = (r: string[], i: number) => (i >= 0 ? (r[i] ?? '').trim() : '');

  const out: GuidedCatalogDiffRow[] = [];
  const updates: BulkProductUpdateInput[] = [];
  const seenProdIds = new Set<string>();

  for (let i = firstIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r.some(Boolean)) continue;
    const rowNum = i + 1;
    const source = r.filter(Boolean).join(' | ');
    const code = get(r, codeCol);
    const rawName = get(r, nameCol);

    const matched =
      (code ? byCode.get(code.toUpperCase()) : undefined) ??
      (rawName ? byName.get(cleanText(rawName)) : undefined);

    if (!matched) {
      out.push({
        row: rowNum,
        source,
        status: 'not_found',
        code,
        itemName: rawName || code || source,
        changes: [],
        beforeText: 'Not found in catalog',
        afterText: '',
        problem: 'No matching Code or Item Name found — skipped so no duplicate SKU is created.',
      });
      continue;
    }

    if (seenProdIds.has(matched.id)) {
      out.push({
        row: rowNum,
        source,
        status: 'problem',
        productId: matched.id,
        code: matched.barcode,
        itemName: matched.name,
        changes: [],
        beforeText: matched.name,
        afterText: '',
        problem: 'Duplicate row for the same SKU in this file.',
      });
      continue;
    }
    seenProdIds.add(matched.id);

    const patch: BulkProductUpdateInput = { id: matched.id };
    const changes: string[] = [];
    const beforeParts: string[] = [];
    const afterParts: string[] = [];
    let rowError: string | null = null;
    let exceedsLabels = false;

    // 1. Weight / Unit (KG)
    if (weightCol >= 0) {
      const rawW = get(r, weightCol);
      const parsedW = parseOptionalNonNegNumber(rawW);
      if (!parsedW.ok) {
        rowError = `Weight / Unit (KG): ${parsedW.error}`;
      } else {
        const curW = matched.weight_kg ?? null;
        if (parsedW.value !== curW) {
          patch.weight_kg = parsedW.value;
          if (parsedW.value == null) patch.clear_weight = true;
          changes.push('Weight');
          beforeParts.push(`Wt: ${curW == null ? 'unset' : `${formatWeightKg(curW)} kg`}`);
          afterParts.push(`Wt: ${parsedW.value == null ? 'unset' : `${formatWeightKg(parsedW.value)} kg`}`);
        }
      }
    }

    // 2. Labels (Label 1..3/4 or comma-separated Labels)
    if (!rowError && (labelCols.length > 0 || labelsListCol >= 0)) {
      const rawLabels: string[] = [];
      for (const c of labelCols) {
        const v = get(r, c);
        if (v) rawLabels.push(v);
      }
      if (labelsListCol >= 0) {
        for (const v of get(r, labelsListCol).split(/[,;]+/).map((x) => x.trim()).filter(Boolean)) {
          rawLabels.push(v);
        }
      }
      const nextLabelIds: string[] = [];
      for (const lbl of rawLabels) {
        const found = findTerm(dict, 'label', lbl);
        if (!found) {
          rowError = `Label "${lbl}" is not in Table Recognition`;
          break;
        }
        if (!nextLabelIds.includes(found.id)) nextLabelIds.push(found.id);
      }
      if (!rowError && nextLabelIds.length > 3) {
        exceedsLabels = true;
        rowError = `Has ${nextLabelIds.length} labels (${rawLabels.join(', ')}) — max 3 allowed per SKU.`;
      } else if (!rowError && matched.structured) {
        const curLabels = matched.label_ids ?? [];
        const same = curLabels.length === nextLabelIds.length && curLabels.every((id, idx) => id === nextLabelIds[idx]);
        if (!same) {
          patch.label_ids = nextLabelIds;
          patch.label_op = 'replace';
          changes.push('Labels');
          beforeParts.push(`Labels: ${curLabels.map(termName).join(' ') || 'none'}`);
          afterParts.push(`Labels: ${nextLabelIds.map(termName).join(' ') || 'none'}`);
        }
      }
    }

    // 3. Optional Category / Grade / Brand / Mark / Size when provided
    if (!rowError && matched.structured && catCol >= 0) {
      const rawCat = get(r, catCol);
      if (rawCat) {
        const cat = findCategory(dict, rawCat);
        if (!cat) rowError = `Category "${rawCat}" is not in Table Recognition`;
        else if (cat.id !== matched.category_id) {
          patch.category_id = cat.id;
          changes.push('Category');
          beforeParts.push(`Cat: ${matched.category_id ? (dict.categoryById.get(matched.category_id)?.name ?? '') : 'none'}`);
          afterParts.push(`Cat: ${cat.name}`);
        }
      }
    }

    if (!rowError && matched.structured && gradeCol >= 0) {
      const rawG = get(r, gradeCol);
      if (!rawG && matched.grade_id != null) {
        patch.clear_grade = true;
        patch.grade_id = null;
        changes.push('Grade');
        beforeParts.push(`Grade: ${termName(matched.grade_id)}`);
        afterParts.push('Grade: none');
      } else if (rawG) {
        const g = findTerm(dict, 'grade', rawG);
        if (!g) rowError = `Grade "${rawG}" is not in Table Recognition`;
        else if (g.id !== matched.grade_id) {
          patch.grade_id = g.id;
          changes.push('Grade');
          beforeParts.push(`Grade: ${termName(matched.grade_id) || 'none'}`);
          afterParts.push(`Grade: ${g.name}`);
        }
      }
    }

    if (!rowError && matched.structured && brandCol >= 0) {
      const rawB = get(r, brandCol);
      if (!rawB && matched.brand_id != null) {
        patch.clear_brand = true;
        patch.brand_id = null;
        changes.push('Brand');
        beforeParts.push(`Brand: ${termName(matched.brand_id)}`);
        afterParts.push('Brand: none');
      } else if (rawB) {
        const b = findTerm(dict, 'brand', rawB);
        if (!b) rowError = `Brand "${rawB}" is not in Table Recognition`;
        else if (b.id !== matched.brand_id) {
          patch.brand_id = b.id;
          changes.push('Brand');
          beforeParts.push(`Brand: ${termName(matched.brand_id) || 'none'}`);
          afterParts.push(`Brand: ${b.name}`);
        }
      }
    }

    if (!rowError && matched.structured && markCol >= 0) {
      const rawMarks = get(r, markCol).split(/[\s,]+/).filter(Boolean);
      const nextMarks: string[] = [];
      for (const mk of rawMarks) {
        const found = findTerm(dict, 'mark', mk);
        if (!found) {
          rowError = `Mark "${mk}" is not in Table Recognition`;
          break;
        }
        if (!nextMarks.includes(found.id)) nextMarks.push(found.id);
      }
      if (!rowError && nextMarks.length > 3) rowError = 'At most 3 marks allowed per SKU';
      if (!rowError) {
        const curMarks = matched.mark_ids ?? [];
        if (curMarks.length !== nextMarks.length || curMarks.some((id, idx) => id !== nextMarks[idx])) {
          patch.mark_ids = nextMarks;
          changes.push('Marks');
          beforeParts.push(`Marks: ${curMarks.map(termName).join(' ') || 'none'}`);
          afterParts.push(`Marks: ${nextMarks.map(termName).join(' ') || 'none'}`);
        }
      }
    }

    if (!rowError && matched.structured && sizeCols.length > 0) {
      const nextSize = sizeCols.map((c) => get(r, c)).filter(Boolean);
      if (nextSize.length > 0) {
        const curSize = matched.size ?? [];
        if (
          curSize.length !== nextSize.length ||
          curSize.some((s, idx) => s.toUpperCase() !== nextSize[idx].toUpperCase())
        ) {
          patch.size = nextSize.slice(0, 5);
          changes.push('Size');
          beforeParts.push(`Size: ${curSize.join(' × ') || 'none'}`);
          afterParts.push(`Size: ${nextSize.slice(0, 5).join(' × ')}`);
        }
      }
    }

    // 4. Unit, Min Stock, Active
    let targetUnit = matched.unit;
    if (!rowError && unitCol >= 0) {
      const rawU = get(r, unitCol);
      if (rawU) {
        const validU = UNITS.find((u) => u.toUpperCase() === cleanText(rawU));
        if (!validU) rowError = `Invalid Unit "${rawU}"`;
        else {
          targetUnit = validU;
          if (validU !== matched.unit) {
            patch.unit = validU;
            changes.push('Unit');
            beforeParts.push(`Unit: ${matched.unit}`);
            afterParts.push(`Unit: ${validU}`);
          }
        }
      }
    }

    if (!rowError && minCol >= 0) {
      const rawM = get(r, minCol);
      if (rawM) {
        const parsedM = parseOptionalNonNegNumber(rawM);
        if (!parsedM.ok || parsedM.value == null) {
          rowError = 'Min Stock must be 0 or more';
        } else if (!allowsDecimals(targetUnit) && !Number.isInteger(parsedM.value)) {
          rowError = `Min Stock must be a whole number for unit ${targetUnit}`;
        } else if (parsedM.value !== Number(matched.min_stock ?? 0)) {
          patch.min_stock = parsedM.value;
          changes.push('Min Stock');
          beforeParts.push(`Min: ${formatPlainNum(matched.min_stock)}`);
          afterParts.push(`Min: ${formatPlainNum(parsedM.value)}`);
        }
      }
    }

    if (!rowError && activeCol >= 0) {
      const rawA = get(r, activeCol);
      if (rawA) {
        const b = parseBoolYesNo(rawA);
        if (b == null) rowError = `Active must be YES or NO (got "${rawA}")`;
        else if (b !== matched.is_active) {
          patch.is_active = b;
          changes.push('Active');
          beforeParts.push(`Active: ${matched.is_active ? 'YES' : 'NO'}`);
          afterParts.push(`Active: ${b ? 'YES' : 'NO'}`);
        }
      }
    }

    if (rowError) {
      out.push({
        row: rowNum,
        source,
        status: exceedsLabels ? 'exceeds_labels' : 'problem',
        productId: matched.id,
        code: matched.barcode,
        itemName: matched.name,
        changes: [],
        beforeText: matched.name,
        afterText: '',
        problem: rowError,
      });
      continue;
    }

    if (!changes.length) {
      out.push({
        row: rowNum,
        source,
        status: 'same',
        productId: matched.id,
        code: matched.barcode,
        itemName: matched.name,
        changes: [],
        beforeText: 'No changes',
        afterText: 'No changes',
      });
      continue;
    }

    updates.push(patch);
    out.push({
      row: rowNum,
      source,
      status: 'update',
      productId: matched.id,
      code: matched.barcode,
      itemName: matched.name,
      changes,
      beforeText: beforeParts.join(' · '),
      afterText: afterParts.join(' · '),
      patch,
    });
  }

  return { rows: out, updates };
}

// Guided Recognition Table Import Parser --------------------------------------------------------

export type GuidedRecognitionRow = {
  row: number;
  kind: 'category' | 'term';
  status: 'new' | 'update' | 'same' | 'problem';
  name: string;
  beforeText: string;
  afterText: string;
  category?: BulkCategoryInput;
  term?: BulkTermInput;
  problem?: string;
};

export function parseGuidedRecognitionImport(
  sheet: string[][],
  data: RecognitionData,
): { rows: GuidedRecognitionRow[]; categories: BulkCategoryInput[]; terms: BulkTermInput[] } {
  const rows = sheet.map((r) => r.map((c) => (c ?? '').toString().trim()));
  const firstIdx = rows.findIndex((r) => r.some(Boolean));
  if (firstIdx < 0) return { rows: [], categories: [], terms: [] };

  const header = rows[firstIdx].map((h) => h.toLowerCase());
  const col = (name: string) => header.indexOf(name.toLowerCase());
  const findCol = (names: string[]) => names.map((n) => col(n)).find((i) => i >= 0) ?? -1;

  const kindCol = findCol(['kind (grade|label|brand|mark)', 'kind', 'type']);
  const catNameCol = findCol(['category name', 'category']);
  const termNameCol = findCol(['term name', 'name']);
  const aliasCol = findCol(['aliases (comma)', 'aliases', 'alias']);
  const unitCol = findCol(['default unit', 'unit']);
  const meaningCol = col('meaning');
  const gradeCol = findCol(['assign grade', 'target grade', 'grade']);

  const gradeByName = new Map(
    data.terms.filter((t) => t.kind === 'grade').map((t) => [cleanText(t.name), t]),
  );
  const catByName = new Map(data.categories.map((c) => [cleanText(c.name), c]));
  const termByKey = new Map(data.terms.map((t) => [`${t.kind}|${cleanText(t.name)}`, t]));

  const out: GuidedRecognitionRow[] = [];
  const categories: BulkCategoryInput[] = [];
  const terms: BulkTermInput[] = [];
  const isCategorySheet = catNameCol >= 0 && kindCol < 0;
  const get = (r: string[], i: number) => (i >= 0 ? (r[i] ?? '').trim() : '');

  for (let i = firstIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r.some(Boolean)) continue;
    const rowNum = i + 1;
    const aliases = get(r, aliasCol)
      .split(',')
      .map((s) => s.trim().replace(/\s+/g, ' '))
      .filter(Boolean);
    const assignGradeRaw = get(r, gradeCol);
    const targetGrade = assignGradeRaw ? gradeByName.get(cleanText(assignGradeRaw)) : undefined;
    if (assignGradeRaw && !targetGrade) {
      out.push({
        row: rowNum,
        kind: isCategorySheet ? 'category' : 'term',
        status: 'problem',
        name: get(r, isCategorySheet ? catNameCol : termNameCol) || `Row ${rowNum}`,
        beforeText: '',
        afterText: '',
        problem: `Assign Grade "${assignGradeRaw}" not found in Grades`,
      });
      continue;
    }

    if (isCategorySheet) {
      const name = get(r, catNameCol).replace(/\s+/g, ' ');
      if (!name) {
        out.push({
          row: rowNum,
          kind: 'category',
          status: 'problem',
          name: `Row ${rowNum}`,
          beforeText: '',
          afterText: '',
          problem: 'Missing Category Name',
        });
        continue;
      }
      const existing = catByName.get(cleanText(name));
      const rawUnit = get(r, unitCol);
      const validUnit = rawUnit
        ? UNITS.find((u) => u.toUpperCase() === cleanText(rawUnit))
        : (existing?.default_unit ?? 'Pcs');
      if (!validUnit) {
        out.push({
          row: rowNum,
          kind: 'category',
          status: 'problem',
          name,
          beforeText: existing ? `${existing.name} (${existing.default_unit})` : '',
          afterText: '',
          problem: `Invalid Default Unit "${rawUnit}"`,
        });
        continue;
      }
      const next: BulkCategoryInput = {
        id: existing?.id ?? null,
        name,
        aliases,
        size_pattern: (existing?.size_pattern ?? []) as SizeBox[],
        default_unit: validUnit,
        target_grade_id: targetGrade ? targetGrade.id : null,
      };
      const unchanged =
        !!existing &&
        existing.name === next.name &&
        existing.default_unit === next.default_unit &&
        (existing.target_grade_id ?? null) === next.target_grade_id &&
        (existing.aliases ?? []).join(',') === next.aliases.join(',');
      if (unchanged) {
        out.push({
          row: rowNum,
          kind: 'category',
          status: 'same',
          name,
          beforeText: 'Unchanged',
          afterText: 'Unchanged',
        });
      } else {
        categories.push(next);
        out.push({
          row: rowNum,
          kind: 'category',
          status: existing ? 'update' : 'new',
          name,
          beforeText: existing ? `Aliases: ${(existing.aliases ?? []).join(', ') || 'none'} · Unit: ${existing.default_unit}` : 'New Category',
          afterText: `Aliases: ${aliases.join(', ') || 'none'} · Unit: ${validUnit}`,
          category: next,
        });
      }
    } else {
      const rawKind = get(r, kindCol).toLowerCase() as TermKind;
      const name = get(r, termNameCol >= 0 ? termNameCol : catNameCol).replace(/\s+/g, ' ');
      if (!['grade', 'label', 'brand', 'mark'].includes(rawKind)) {
        out.push({
          row: rowNum,
          kind: 'term',
          status: 'problem',
          name: name || `Row ${rowNum}`,
          beforeText: '',
          afterText: '',
          problem: `Kind "${get(r, kindCol)}" must be grade, label, brand, or mark`,
        });
        continue;
      }
      if (!name) {
        out.push({
          row: rowNum,
          kind: 'term',
          status: 'problem',
          name: `Row ${rowNum}`,
          beforeText: '',
          afterText: '',
          problem: 'Missing Term Name',
        });
        continue;
      }
      const existing = termByKey.get(`${rawKind}|${cleanText(name)}`);
      const meaning = get(r, meaningCol) || null;
      const next: BulkTermInput = {
        id: existing?.id ?? null,
        kind: rawKind,
        name,
        aliases,
        meaning,
        target_grade_id: rawKind === 'grade' ? null : (targetGrade ? targetGrade.id : null),
      };
      const unchanged =
        !!existing &&
        existing.name === next.name &&
        (existing.meaning ?? null) === next.meaning &&
        (existing.target_grade_id ?? null) === next.target_grade_id &&
        (existing.aliases ?? []).join(',') === next.aliases.join(',');
      if (unchanged) {
        out.push({
          row: rowNum,
          kind: 'term',
          status: 'same',
          name: `${rawKind}: ${name}`,
          beforeText: 'Unchanged',
          afterText: 'Unchanged',
        });
      } else {
        terms.push(next);
        out.push({
          row: rowNum,
          kind: 'term',
          status: existing ? 'update' : 'new',
          name: `${rawKind}: ${name}`,
          beforeText: existing ? `Aliases: ${(existing.aliases ?? []).join(', ') || 'none'}` : `New ${rawKind}`,
          afterText: `Aliases: ${aliases.join(', ') || 'none'}${meaning ? ` · ${meaning}` : ''}`,
          term: next,
        });
      }
    }
  }

  return { rows: out, categories, terms };
}

export type UnusedAliasCandidate = {
  spelling: string;
  productId: string;
  productName: string;
  reason: string;
};

/** Flags OCR aliases that look noisy (very short/numeric, multi-word clutter, or pointing to missing/archived SKU). */
export function findNoisyAliases(
  spellings: [string, string][],
  products: Product[],
): UnusedAliasCandidate[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  const out: UnusedAliasCandidate[] = [];
  for (const [spelling, productId] of spellings) {
    const prod = byId.get(productId);
    if (!prod) {
      out.push({ spelling, productId, productName: '(Deleted / Missing SKU)', reason: 'Target item missing' });
    } else if (!prod.is_active) {
      out.push({ spelling, productId, productName: prod.name, reason: 'Target item archived' });
    } else if (/^\d{1,5}$/.test(spelling.trim()) || spelling.trim().length <= 3) {
      out.push({ spelling, productId, productName: prod.name, reason: 'Short / numeric noise' });
    }
  }
  return out;
}

export type { BulkAliasInput };
