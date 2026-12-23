// Excel import & Stock Opname adjustment parser:
//  - Item import mode (plain names or template): checks before anything is saved.
//  - Stock Opname / Adjust mode: matches ONLY existing products (never creates duplicates).
import type { ImportAdjustmentRow, ImportItem } from './api';
import { familyKey, importGradeName, mappedGradeId } from './grades';
import {
  allowsDecimals,
  applySizeDefaults,
  cleanText,
  findCategory,
  findTerm,
  nameFromText,
  sizeBoxesAgree,
  splitName,
  UNITS,
  type Dictionary,
  type Parts,
} from './recognize';
import type { Location, Product, TermKind } from './types';

export const TEMPLATE_HEADER = [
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
  'Min stock',
  'Code',
  'Qty',
  'Location',
  'Remark',
];

export const TEMPLATE_EXAMPLE = [
  'PLAT BESI',
  '',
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
  '5',
  '',
  '',
  '',
  '',
];

export const OPNAME_TEMPLATE_HEADER = [
  'Code',
  'Name',
  'Label 1',
  'Label 2',
  'Label 3',
  'Unit',
  'Weight / Unit (KG)',
  'Qty',
  'Location',
  'Note',
];

export const OPNAME_TEMPLATE_EXAMPLE = [
  '',
  "PLAT BESI B · SS400 · 10mm × 4' × 8' · KP",
  'SS400',
  '',
  '',
  'Lembar',
  '62.8',
  '12',
  'WRH',
  'Stock opname',
];

export type ImportStatus = 'new' | 'exists' | 'repeat' | 'problem';

export type ImportRow = {
  /** Row number in the sheet (1 = first row). */
  row: number;
  source: string;
  status: ImportStatus;
  name?: string;
  item?: ImportItem;
  problem?: string;
};

export type ImportCheck = {
  layout: 'names' | 'template';
  rows: ImportRow[];
  /** List entries the import will add (template layout), e.g. "Brand: KP". */
  newEntries: string[];
};

export type AdjustStatus = 'adjust' | 'same' | 'not_found' | 'repeat' | 'problem';

export type AdjustRow = {
  row: number;
  source: string;
  status: AdjustStatus;
  productId?: string;
  productName?: string;
  barcode?: string;
  unit?: string;
  locationId?: string;
  locationCode?: string;
  qty?: number;
  currentQty?: number | null;
  note?: string;
  payload?: ImportAdjustmentRow;
  problem?: string;
};

export type AdjustCheck = {
  layout: 'opname' | 'template' | 'names';
  rows: AdjustRow[];
  usesDefaultLocation: boolean;
};

const CODE_HEADERS = ['code', 'barcode', 'kode', 'sku', 'item code'];
const NAME_HEADERS = ['name', 'item', 'item name', 'nama', 'nama barang', 'barang', 'description', 'deskripsi'];

const unitOf = (text: string) => UNITS.find((u) => u.toUpperCase() === cleanText(text)) ?? null;

export type ImportPlace = Pick<Location, 'code' | 'name' | 'aliases'> & { id?: string };

const QTY_HEADERS = [
  'qty',
  'quantity',
  'opening',
  'opening stock',
  'on hand',
  'stock qty',
  'jumlah',
  'stok',
  'counted',
  'actual',
  'opname',
  'stok fisik',
  'real',
  'real stock',
];
const LOC_HEADERS = ['location', 'loc', 'warehouse', 'gudang', 'lokasi'];
const REMARK_HEADERS = ['remark', 'note', 'notes', 'grade note', 'grade remark', 'catatan'];

function matchPlace<T extends ImportPlace>(text: string, places: T[]): T | undefined {
  const t = cleanText(text);
  if (!t) return undefined;
  return places.find(
    (p) => cleanText(p.code) === t || cleanText(p.name) === t || (p.aliases ?? []).some((a) => cleanText(a) === t),
  );
}

/** Blank quantity leaves stock alone. A remark on the standard grade is dropped. */
function openingOf(
  item: ImportItem,
  qtyText: string,
  locationText: string,
  remarkText: string,
  standardGrade: string | null,
  places: ImportPlace[] | null,
): string | undefined {
  const rawQty = qtyText.trim();
  if (rawQty) {
    const n = Number(rawQty.replace(',', '.'));
    if (!(n >= 0)) return 'Opening stock must be 0 or more';
    if (!allowsDecimals(item.unit) && !Number.isInteger(n)) return `${item.unit} is counted in whole numbers`;
    item.qty = n > 0 ? n : null;
  }
  const loc = locationText.trim();
  if (loc) {
    if (places && !matchPlace(loc, places)) return `Location "${loc}" was not found`;
    item.location = loc;
  } else if (item.qty && places && places.length === 0) {
    return 'Add a location before importing opening stock';
  }
  const remark = remarkText.trim();
  if (remark.length > 400) return 'Remark must be 400 characters or less';
  const standard = standardGrade?.trim().toUpperCase() ?? '';
  if (remark && item.grade?.trim().toUpperCase() !== standard) item.remark = remark;
  return undefined;
}

const idsOf = (names: string[], kind: TermKind, dict: Dictionary) =>
  names.map((n) => findTerm(dict, kind, n)?.id).filter((id): id is string => !!id);

/** Parts used only to see which recognition entry assigns a grade. */
function partsForGrade(
  dict: Dictionary,
  input: { categoryId: string | null; labels: string[]; brand: string | null; marks: string[] },
): Parts {
  return {
    categoryId: input.categoryId,
    gradeId: null,
    labelIds: idsOf(input.labels, 'label', dict),
    brandId: input.brand ? (findTerm(dict, 'brand', input.brand)?.id ?? null) : null,
    markIds: idsOf(input.marks, 'mark', dict),
    size: [],
    unknown: [],
    extraBrands: [],
    sizeDoubt: false,
  };
}

function resolveImportParts(item: ImportItem, dict: Dictionary): Parts | null {
  const cat = findCategory(dict, item.category);
  if (!cat) return null;
  return {
    categoryId: cat.id,
    gradeId: item.grade ? (findTerm(dict, 'grade', item.grade)?.id ?? null) : null,
    labelIds: idsOf(item.labels, 'label', dict),
    brandId: item.brand ? (findTerm(dict, 'brand', item.brand)?.id ?? null) : null,
    markIds: idsOf(item.marks, 'mark', dict),
    size: item.size,
    unknown: [],
    extraBrands: [],
    sizeDoubt: false,
  };
}

function ungradedFamilySig(p: {
  category_id: string | null;
  label_ids: string[];
  size: string[];
  brand_id: string | null;
  mark_ids: string[];
}): string {
  return [
    p.category_id ?? '',
    [...(p.label_ids ?? [])].sort().join(','),
    (p.size ?? []).join('×').toUpperCase(),
    p.brand_id ?? '',
    [...(p.mark_ids ?? [])].sort().join(','),
  ].join('|');
}

export function checkImport(
  sheet: string[][],
  dict: Dictionary,
  products: Product[],
  standardGrade: string | null = null,
  places: ImportPlace[] | null = null,
): ImportCheck {
  const rows = sheet.map((r) => r.map((c) => (c ?? '').toString().trim()));
  const firstIdx = rows.findIndex((r) => r.some(Boolean));
  const header = (rows[firstIdx] ?? []).map((c) => c.toLowerCase());
  const col = (name: string) => header.indexOf(name.toLowerCase());
  const findCol = (names: string[]) => names.map((n) => col(n)).find((i) => i >= 0) ?? -1;
  const qtyCol = findCol(QTY_HEADERS);
  const locCol = findCol(LOC_HEADERS);
  const remarkCol = findCol(REMARK_HEADERS);

  const existing = new Set(products.filter((p) => p.structured).map((p) => p.name.toUpperCase()));
  const existingBarcodes = new Set(
    products.map((p) => p.barcode?.trim().toUpperCase()).filter((b): b is string => !!b),
  );
  const ungradedFamilies = new Set(
    products.filter((p) => p.structured && !p.grade_id).map((p) => ungradedFamilySig(p)),
  );
  const stdUpper = standardGrade?.trim().toUpperCase() ?? '';
  const inFile = new Map<string, number>();
  const out: ImportRow[] = [];
  const newEntries = new Set<string>();

  const finish = (r: ImportRow) => {
    if (r.status === 'new' && r.name) {
      const key = r.name.toUpperCase();
      const barcode = r.item?.barcode?.trim().toUpperCase();
      const parts = r.item ? resolveImportParts(r.item, dict) : null;
      const itemGrade = r.item?.grade?.trim().toUpperCase() ?? '';
      const matchesUngraded =
        parts &&
        (!itemGrade || itemGrade === stdUpper) &&
        ungradedFamilies.has(
          ungradedFamilySig({
            category_id: parts.categoryId,
            label_ids: parts.labelIds,
            size: parts.size,
            brand_id: parts.brandId,
            mark_ids: parts.markIds,
          }),
        );

      if (existing.has(key) || (barcode && existingBarcodes.has(barcode)) || matchesUngraded) {
        r.status = 'exists';
        if (matchesUngraded && !existing.has(key)) {
          r.problem = 'Matches existing ungraded item (no duplicate created)';
        }
      } else if (inFile.has(key)) {
        r.status = 'repeat';
        r.problem = `Same as row ${inFile.get(key)}`;
      } else {
        inFile.set(key, r.row);
      }
    }
    out.push(r);
  };

  // Template layout ---------------------------------------------------------------------------------
  if (col('category') >= 0) {
    const idx = {
      category: col('category'),
      grade: col('grade'),
      labels: [col('label 1'), col('label 2'), col('label 3'), col('label')].filter((i) => i >= 0),
      size: [col('size 1'), col('size 2'), col('size 3'), col('size 4'), col('size 5'), col('size')].filter(
        (i) => i >= 0,
      ),
      brand: col('brand'),
      mark: col('mark'),
      unit: col('unit'),
      weight: findCol([
        'weight / unit (kg)',
        'weight/unit (kg)',
        'weight (kg)',
        'weight_kg',
        'weight',
        'berat (kg)',
        'berat',
      ]),
      min: findCol(['min stock', 'min_stock', 'min']),
      code: findCol(CODE_HEADERS),
    };
    const get = (r: string[], i: number) => (i >= 0 ? (r[i] ?? '') : '');
    /** The list's own spelling, or the text as a new entry. */
    const canon = (kind: TermKind, text: string, label: string) => {
      const t = cleanText(text);
      if (!t) return '';
      const found = findTerm(dict, kind, t);
      if (!found) newEntries.add(`${label}: ${t}`);
      return found?.name ?? t;
    };

    rows.forEach((r, i) => {
      if (i <= firstIdx || !r.some(Boolean)) return;
      const source = r.filter(Boolean).join(' | ');
      const catText = cleanText(get(r, idx.category));
      if (!catText) return finish({ row: i + 1, source, status: 'problem', problem: 'No category' });
      const cat = findCategory(dict, catText);
      if (!cat) newEntries.add(`Category: ${catText}`);
      const unitText = get(r, idx.unit);
      const unit = unitText ? unitOf(unitText) : (cat?.default_unit ?? null);
      if (!unit) {
        return finish({
          row: i + 1,
          source,
          status: 'problem',
          problem: unitText ? `Unit "${unitText}": use ${UNITS.join(', ')}` : 'No unit',
        });
      }
      const rawWeight = get(r, idx.weight).trim().replace(',', '.');
      let weightKg: number | null = null;
      if (rawWeight) {
        const w = Number(rawWeight);
        if (!Number.isFinite(w) || w < 0) {
          return finish({
            row: i + 1,
            source,
            status: 'problem',
            problem: 'Weight / Unit (KG) must be 0 or more',
          });
        }
        weightKg = w;
      }
      const min = Number(get(r, idx.min).replace(',', '.') || 0);
      const labels = idx.labels
        .map((c) => canon('label', get(r, c), 'Label'))
        .filter(Boolean)
        .slice(0, 3);
      const marks = get(r, idx.mark)
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((m) => canon('mark', m, 'Mark'))
        .slice(0, 3);
      const brand = canon('brand', get(r, idx.brand), 'Brand') || null;
      const item: ImportItem = {
        category: cat?.name ?? catText,
        grade: importGradeName(
          dict,
          partsForGrade(dict, { categoryId: cat?.id ?? null, labels, brand, marks }),
          standardGrade,
          canon('grade', get(r, idx.grade), 'Grade'),
        ),
        labels,
        size: idx.size
          .map((c) => get(r, c))
          .filter(Boolean)
          .slice(0, 5),
        brand,
        marks,
        unit,
        min_stock: Number.isFinite(min) && min > 0 ? min : 0,
        weight_kg: weightKg,
        barcode: get(r, idx.code) || null,
      };
      if (cat) item.size = applySizeDefaults(item.size, cat.size_pattern);
      const openingProblem = openingOf(
        item,
        get(r, qtyCol),
        get(r, locCol),
        get(r, remarkCol),
        standardGrade,
        places,
      );
      if (openingProblem) {
        return finish({ row: i + 1, source, status: 'problem', problem: openingProblem, item, name: nameFromText(item) });
      }
      finish({ row: i + 1, source, status: 'new', item, name: nameFromText(item) });
    });
    return { layout: 'template', rows: out, newEntries: [...newEntries].sort() };
  }

  // Plain names -------------------------------------------------------------------------------------
  const nameCol = Math.max(0, NAME_HEADERS.map((h) => col(h)).find((i) => i >= 0) ?? -1);
  const hasHeader = NAME_HEADERS.some((h) => col(h) >= 0);
  rows.forEach((r, i) => {
    if (i < firstIdx || (hasHeader && i === firstIdx)) return;
    const source = (r[nameCol] || r.find(Boolean) || '').trim();
    if (!source) return;
    const parts = splitName(source, dict);
    const cat = parts.categoryId ? dict.categoryById.get(parts.categoryId) : undefined;
    let problem: string | undefined;
    if (!cat) problem = 'Category not in the Recognition Table';
    else if (parts.unknown.length) problem = `Not understood: ${parts.unknown.join(' ')}`;
    else if (parts.extraBrands.length) problem = 'More than one brand';
    if (!cat || problem) return finish({ row: i + 1, source, status: 'problem', problem });

    const term = (id: string | null) => (id ? (dict.termById.get(id)?.name ?? '') : '');
    const item: ImportItem = {
      category: cat.name,
      grade: importGradeName(dict, parts, standardGrade),
      labels: parts.labelIds.map(term),
      size: applySizeDefaults(parts.size, cat.size_pattern),
      brand: term(parts.brandId) || null,
      marks: parts.markIds.map(term),
      unit: cat.default_unit,
      min_stock: 0,
    };
    const openingProblem = openingOf(
      item,
      qtyCol >= 0 ? (r[qtyCol] ?? '') : '',
      locCol >= 0 ? (r[locCol] ?? '') : '',
      remarkCol >= 0 ? (r[remarkCol] ?? '') : '',
      standardGrade,
      places,
    );
    if (openingProblem) {
      return finish({ row: i + 1, source, status: 'problem', problem: openingProblem, item, name: nameFromText(item) });
    }
    finish({ row: i + 1, source, status: 'new', item, name: nameFromText(item) });
  });
  return { layout: 'names', rows: out, newEntries: [] };
}

function sameIdSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = new Set(a);
  return b.every((id) => sa.has(id));
}

function matchProductByParts(
  parts: Parts,
  products: Product[],
  dict: Dictionary,
  standardGradeId: string | null,
): { product?: Product; error?: string } {
  if (!parts.categoryId) return {};
  const candidates = products.filter(
    (p) =>
      p.structured &&
      p.category_id === parts.categoryId &&
      (p.brand_id ?? null) === (parts.brandId ?? null) &&
      sameIdSet(p.label_ids ?? [], parts.labelIds) &&
      sameIdSet(p.mark_ids ?? [], parts.markIds) &&
      sizeBoxesAgree(parts.size, p.size ?? []),
  );
  if (!candidates.length) return {};

  const targetGradeId = parts.gradeId ?? mappedGradeId(parts, dict);
  if (targetGradeId) {
    const exact = candidates.find((p) => p.grade_id === targetGradeId);
    if (exact) return { product: exact };
    return {};
  }

  const active = candidates.filter((p) => p.is_active);
  const pool = active.length ? active : candidates;
  if (pool.length === 1) return { product: pool[0] };

  if (standardGradeId) {
    const std = pool.find((p) => p.grade_id === standardGradeId);
    if (std) return { product: std };
  }
  const ungraded = pool.find((p) => !p.grade_id);
  if (ungraded && pool.length === 1) return { product: ungraded };

  const grades = pool
    .map((p) => (p.grade_id ? (dict.termById.get(p.grade_id)?.name ?? '?') : 'None'))
    .join(', ');
  return { error: `Multiple grades (${grades}) match — add Grade or Code` };
}

/**
 * Stock Opname / Real-Time Adjustment parser.
 * Matches rows ONLY against existing products (by Barcode, Exact Name, or Structured Parts).
 * Never auto-creates new products or categories, eliminating item duplication on adjustment.
 */
export function checkAdjustments(
  sheet: string[][],
  dict: Dictionary,
  products: Product[],
  options: {
    standardGrade?: string | null;
    standardGradeId?: string | null;
    places: (ImportPlace & { id: string })[];
    defaultLocation: (ImportPlace & { id: string }) | null;
    stockByKey?: Map<string, number>;
    defaultNote?: string;
  },
): AdjustCheck {
  const rows = sheet.map((r) => r.map((c) => (c ?? '').toString().trim()));
  const firstIdx = rows.findIndex((r) => r.some(Boolean));
  if (firstIdx < 0) return { layout: 'opname', rows: [], usesDefaultLocation: false };

  const header = rows[firstIdx].map((c) => c.toLowerCase());
  const col = (name: string) => header.indexOf(name.toLowerCase());
  const findCol = (names: string[]) => names.map((n) => col(n)).find((i) => i >= 0) ?? -1;

  const isTemplate = col('category') >= 0;
  const codeCol = findCol(CODE_HEADERS);
  const nameCol = findCol(NAME_HEADERS);
  const qtyCol = findCol(QTY_HEADERS);
  const locCol = findCol(LOC_HEADERS);
  const remarkCol = findCol(REMARK_HEADERS);
  const hasHeader = isTemplate || codeCol >= 0 || nameCol >= 0 || qtyCol >= 0;

  // Lookup indexes (active products preferred when same barcode/name exists)
  const orderedProducts = [...products].sort((a, b) => Number(b.is_active) - Number(a.is_active));
  const byBarcode = new Map<string, Product>();
  const byExactName = new Map<string, Product>();
  const byFamilyKey = new Map<string, Product[]>();
  for (const p of orderedProducts) {
    const b = p.barcode?.trim().toUpperCase();
    if (b && !byBarcode.has(b)) byBarcode.set(b, p);
    const n = cleanText(p.name);
    if (n && !byExactName.has(n)) byExactName.set(n, p);
    const fk = familyKey(p);
    byFamilyKey.set(fk, [...(byFamilyKey.get(fk) ?? []), p]);
  }

  const stdGradeId =
    options.standardGradeId ??
    (options.standardGrade ? (findTerm(dict, 'grade', options.standardGrade)?.id ?? null) : null);
  const seenItemLoc = new Map<string, number>();
  const out: AdjustRow[] = [];
  let usesDefaultLocation = false;
  const get = (r: string[], i: number) => (i >= 0 ? (r[i] ?? '').trim() : '');

  const tmplIdx = isTemplate
    ? {
        category: col('category'),
        grade: col('grade'),
        labels: [col('label 1'), col('label 2'), col('label 3'), col('label')].filter((i) => i >= 0),
        size: [col('size 1'), col('size 2'), col('size 3'), col('size 4'), col('size 5'), col('size')].filter(
          (i) => i >= 0,
        ),
        brand: col('brand'),
        mark: col('mark'),
      }
    : null;

  rows.forEach((r, i) => {
    if (i < firstIdx || (hasHeader && i === firstIdx) || !r.some(Boolean)) return;
    const rowNum = i + 1;
    const source = r.filter(Boolean).join(' | ');

    const rawCode = hasHeader ? get(r, codeCol) : '';
    const rawName = hasHeader ? (nameCol >= 0 ? get(r, nameCol) : '') : (r[0] ?? '').trim();
    const rawQty = hasHeader ? get(r, qtyCol) : (r[1] ?? '').trim();
    const rawLoc = hasHeader ? get(r, locCol) : (r[2] ?? '').trim();
    const rawNote = hasHeader ? get(r, remarkCol) : (r[3] ?? '').trim();

    // 1. Resolve Location
    let loc = rawLoc ? matchPlace(rawLoc, options.places) : undefined;
    if (rawLoc && !loc) {
      out.push({ row: rowNum, source, status: 'problem', problem: `Location "${rawLoc}" not found` });
      return;
    }
    if (!loc) {
      if (!options.defaultLocation) {
        out.push({ row: rowNum, source, status: 'problem', problem: 'Pick a default location above or add Location column' });
        return;
      }
      loc = options.defaultLocation;
      usesDefaultLocation = true;
    }

    // 2. Parse Quantity (0 IS valid for opname!)
    if (!rawQty) {
      out.push({ row: rowNum, source, status: 'problem', problem: 'Missing counted Qty' });
      return;
    }
    const qtyNum = Number(rawQty.replace(',', '.'));
    if (!Number.isFinite(qtyNum) || qtyNum < 0) {
      out.push({ row: rowNum, source, status: 'problem', problem: 'Qty must be 0 or more' });
      return;
    }

    // 3. Resolve existing product ONLY (never creates new products!)
    let matched: Product | undefined;
    let matchProblem: string | undefined;

    if (rawCode) {
      matched = byBarcode.get(rawCode.trim().toUpperCase());
    }

    if (!matched && tmplIdx) {
      const catText = cleanText(get(r, tmplIdx.category));
      const cat = catText ? findCategory(dict, catText) : undefined;
      if (cat) {
        const labels = tmplIdx.labels
          .map((c) => findTerm(dict, 'label', get(r, c))?.name ?? cleanText(get(r, c)))
          .filter(Boolean)
          .slice(0, 3);
        const marks = get(r, tmplIdx.mark)
          .split(/[\s,]+/)
          .filter(Boolean)
          .map((m) => findTerm(dict, 'mark', m)?.name ?? cleanText(m))
          .slice(0, 3);
        const brand = findTerm(dict, 'brand', get(r, tmplIdx.brand))?.name ?? (cleanText(get(r, tmplIdx.brand)) || null);
        const gradeText = findTerm(dict, 'grade', get(r, tmplIdx.grade))?.name ?? cleanText(get(r, tmplIdx.grade));
        const sizeBoxes = applySizeDefaults(
          tmplIdx.size.map((c) => get(r, c)).filter(Boolean).slice(0, 5),
          cat.size_pattern,
        );
        const built = nameFromText({
          category: cat.name,
          grade: importGradeName(
            dict,
            partsForGrade(dict, { categoryId: cat.id, labels, brand, marks }),
            options.standardGrade ?? null,
            gradeText,
          ),
          labels,
          size: sizeBoxes,
          brand,
          marks,
        });
        matched = byExactName.get(cleanText(built));
        if (!matched) {
          const res = matchProductByParts(
            {
              categoryId: cat.id,
              gradeId: gradeText ? (findTerm(dict, 'grade', gradeText)?.id ?? null) : null,
              labelIds: idsOf(labels, 'label', dict),
              brandId: brand ? (findTerm(dict, 'brand', brand)?.id ?? null) : null,
              markIds: idsOf(marks, 'mark', dict),
              size: sizeBoxes,
              unknown: [],
              extraBrands: [],
              sizeDoubt: false,
            },
            products,
            dict,
            stdGradeId,
          );
          matched = res.product;
          matchProblem = res.error;
        }
      }
    }

    if (!matched && !matchProblem && rawName) {
      const cleaned = cleanText(rawName);
      matched = byExactName.get(cleaned) ?? byBarcode.get(rawName.trim().toUpperCase());
      if (!matched) {
        const parts = splitName(rawName, dict, true);
        if (parts.categoryId && !parts.unknown.length && !parts.extraBrands.length) {
          const cat = dict.categoryById.get(parts.categoryId);
          const termName = (id: string | null) => (id ? (dict.termById.get(id)?.name ?? '') : '');
          const normParts: Parts = {
            ...parts,
            size: cat ? applySizeDefaults(parts.size, cat.size_pattern) : parts.size,
          };
          if (cat) {
            const candidateName = nameFromText({
              category: cat.name,
              grade: importGradeName(dict, normParts, options.standardGrade ?? null),
              labels: normParts.labelIds.map(termName),
              size: normParts.size,
              brand: termName(normParts.brandId) || null,
              marks: normParts.markIds.map(termName),
            });
            matched = byExactName.get(cleanText(candidateName));
          }
          if (!matched) {
            const res = matchProductByParts(normParts, products, dict, stdGradeId);
            matched = res.product;
            matchProblem = res.error;
          }
        }
      }
    }

    if (matchProblem) {
      out.push({ row: rowNum, source, status: 'problem', problem: matchProblem });
      return;
    }

    if (!matched) {
      out.push({
        row: rowNum,
        source,
        status: 'not_found',
        qty: qtyNum,
        locationId: loc.id,
        locationCode: loc.code,
        problem: 'Item not found in Stock Oversee (no duplicate created)',
      });
      return;
    }

    // 4. Whole-number unit check
    if (!allowsDecimals(matched.unit) && !Number.isInteger(qtyNum)) {
      out.push({
        row: rowNum,
        source,
        status: 'problem',
        productId: matched.id,
        productName: matched.name,
        barcode: matched.barcode,
        unit: matched.unit,
        locationId: loc.id,
        locationCode: loc.code,
        problem: `${matched.unit} must be a whole number`,
      });
      return;
    }

    // 5. Deduplicate rows pointing to the same item + location within the sheet
    const dedupKey = `${matched.id}|${loc.id}`;
    const prevRow = seenItemLoc.get(dedupKey);
    if (prevRow != null) {
      out.push({
        row: rowNum,
        source,
        status: 'repeat',
        productId: matched.id,
        productName: matched.name,
        barcode: matched.barcode,
        unit: matched.unit,
        locationId: loc.id,
        locationCode: loc.code,
        qty: qtyNum,
        problem: `Duplicate item & location (already on row ${prevRow})`,
      });
      return;
    }
    seenItemLoc.set(dedupKey, rowNum);

    const currentQty = options.stockByKey?.get(`${loc.id}|${matched.id}`) ?? null;
    const unchanged = currentQty != null && Math.abs(qtyNum - currentQty) <= 1e-6;
    const note = rawNote || options.defaultNote || 'Stock Opname';

    out.push({
      row: rowNum,
      source,
      status: unchanged ? 'same' : 'adjust',
      productId: matched.id,
      productName: matched.name,
      barcode: matched.barcode,
      unit: matched.unit,
      locationId: loc.id,
      locationCode: loc.code,
      qty: qtyNum,
      currentQty,
      note,
      payload: unchanged
        ? undefined
        : {
            row: rowNum,
            product_id: matched.id,
            barcode: matched.barcode,
            name: matched.name,
            location_id: loc.id,
            qty: qtyNum,
            note,
          },
    });
  });

  const layout = isTemplate ? 'template' : codeCol >= 0 || qtyCol >= 0 ? 'opname' : 'names';
  return { layout, rows: out, usesDefaultLocation };
}

const HEADER_NOISE_RE = /^(?:no\.?|item|name|nama(?:\s+barang)?|code|qty|jumlah|stok|stock\s+opname|daftar\s+barang)$/i;
const COUNT_UNIT_LIST = '(?:PCS|LEMBAR|LBR|BATANG|BTG|ROLL|DUS|KG|UNIT|PACK|SET)';
const DELIM_QTY_RE = new RegExp(
  `^(.+?)\\s*(?:=|->|=>|:|\\t|;)\\s*(\\d+(?:[.,]\\d+)?)\\s*${COUNT_UNIT_LIST}?$`,
  'i',
);
const UNIT_QTY_RE = new RegExp(
  `^(.+?)\\s+(\\d+(?:[.,]\\d+)?)\\s*${COUNT_UNIT_LIST}\\.?$`,
  'i',
);

/**
 * Converts OCR text blocks (or user-edited photo text lines) from a submitted PNG/photo into a
 * spreadsheet matrix compatible with `checkImport` or `checkAdjustments`.
 */
export function parsePhotoLinesToSheet(rawText: string, mode: 'new' | 'adjust'): string[][] {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^[\s•\-*]+/, '')
        .replace(/^\d{1,3}[.)]\s+/, '')
        .trim(),
    )
    .filter((line) => line.length >= 2 && !HEADER_NOISE_RE.test(line.replace(/\s+/g, ' ')));

  if (mode === 'new') {
    return lines.map((line) => [line.replace(/\s+/g, ' ')]);
  }

  const out: string[][] = [['Code', 'Name', 'Qty']];
  for (const rawLine of lines) {
    const collapsed = rawLine.replace(/\s+/g, ' ');
    let namePart = collapsed;
    let qtyPart = '';

    const delimMatch = DELIM_QTY_RE.exec(collapsed);
    if (delimMatch) {
      namePart = delimMatch[1].trim();
      qtyPart = delimMatch[2].replace(',', '.');
    } else {
      const unitMatch = UNIT_QTY_RE.exec(collapsed);
      if (unitMatch) {
        namePart = unitMatch[1].trim();
        qtyPart = unitMatch[2].replace(',', '.');
      } else {
        // Separated column with >=2 spaces or tab delimiter before trailing count
        const spaced = /^(.*\S)(?:\t+|\s{2,})(\d+(?:[.,]\d+)?)$/.exec(rawLine);
        if (spaced) {
          namePart = spaced[1].replace(/\s+/g, ' ').trim();
          qtyPart = spaced[2].replace(',', '.');
        }
      }
    }

    if (namePart) {
      out.push(['', namePart, qtyPart]);
    }
  }
  return out;
}
