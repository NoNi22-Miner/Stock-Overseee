import { type ComponentRef, useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, Switch, TextInput, View } from 'react-native';
import { Button, Card, Chip, styles, Text } from '../ui';
import { familyKey } from '../../lib/grades';
import { allowsDecimals, UNITS, type Dictionary } from '../../lib/recognize';
import type { RecognitionData } from '../../lib/recognition';
import { colors, fs } from '../../lib/theme';
import type { BulkProductUpdateInput, LabelBulkOp, Product } from '../../lib/types';
import {
  applyBulkLabelOp,
  effectiveUnitWeightKg,
  familySiblingIds,
  formatPlainNum,
  formatWeightKg,
  isMissingWeight,
  parseOptionalNonNegNumber,
  previewUpdatedProductName,
  totalWeightKg,
} from '../../lib/webEditor';

export type ProductCellDraft = {
  barcode: string;
  category_id: string | null;
  grade_id: string | null;
  label_ids: string[];
  size: string[];
  brand_id: string | null;
  mark_ids: string[];
  unit: string;
  weight_kg: string;
  min_stock: string;
  is_active: boolean;
  apply_weight_to_family?: boolean;
};

export function productToDraft(p: Product): ProductCellDraft {
  return {
    barcode: p.barcode ?? '',
    category_id: p.category_id,
    grade_id: p.grade_id,
    label_ids: [...(p.label_ids ?? [])],
    size: [...(p.size ?? [])],
    brand_id: p.brand_id,
    mark_ids: [...(p.mark_ids ?? [])],
    unit: p.unit,
    weight_kg: p.weight_kg != null ? formatWeightKg(p.weight_kg) : '',
    min_stock: formatPlainNum(Number(p.min_stock ?? 0)),
    is_active: p.is_active,
  };
}

function sameArr(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

export function diffProductDraft(
  p: Product,
  draft: ProductCellDraft,
  dict: Dictionary,
): {
  patch: BulkProductUpdateInput | null;
  changes: string[];
  before: string;
  after: string;
  error: string | null;
} {
  const termName = (id: string | null) => (id ? (dict.termById.get(id)?.name ?? '') : '');
  const catName = (id: string | null) => (id ? (dict.categoryById.get(id)?.name ?? '') : '');

  const parsedW = parseOptionalNonNegNumber(draft.weight_kg);
  if (!parsedW.ok) {
    return { patch: null, changes: [], before: '', after: '', error: `${p.name}: Weight — ${parsedW.error}` };
  }
  const parsedMin = parseOptionalNonNegNumber(draft.min_stock);
  if (!parsedMin.ok || parsedMin.value == null) {
    return { patch: null, changes: [], before: '', after: '', error: `${p.name}: Min Stock must be 0 or more` };
  }
  if (!allowsDecimals(draft.unit) && !Number.isInteger(parsedMin.value)) {
    return {
      patch: null,
      changes: [],
      before: '',
      after: '',
      error: `${p.name}: Min Stock must be a whole number for ${draft.unit}`,
    };
  }
  if (draft.label_ids.length > 3) {
    return { patch: null, changes: [], before: '', after: '', error: `${p.name}: Max 3 labels per SKU` };
  }
  if (draft.mark_ids.length > 3) {
    return { patch: null, changes: [], before: '', after: '', error: `${p.name}: Max 3 marks per SKU` };
  }
  if (draft.size.filter(Boolean).length > 5) {
    return { patch: null, changes: [], before: '', after: '', error: `${p.name}: Max 5 size boxes per SKU` };
  }

  const patch: BulkProductUpdateInput = { id: p.id };
  const changes: string[] = [];
  const beforeParts: string[] = [];
  const afterParts: string[] = [];

  if (draft.barcode.trim() && draft.barcode.trim() !== (p.barcode ?? '')) {
    patch.barcode = draft.barcode.trim();
    changes.push('Code');
    beforeParts.push(`Code: ${p.barcode || '—'}`);
    afterParts.push(`Code: ${patch.barcode}`);
  }

  if (p.structured) {
    if (draft.category_id !== p.category_id) {
      patch.category_id = draft.category_id;
      changes.push('Category');
      beforeParts.push(`Cat: ${catName(p.category_id) || '—'}`);
      afterParts.push(`Cat: ${catName(draft.category_id) || '—'}`);
    }
    if (draft.grade_id !== p.grade_id) {
      patch.grade_id = draft.grade_id;
      if (draft.grade_id == null) patch.clear_grade = true;
      changes.push('Grade');
      beforeParts.push(`Grade: ${termName(p.grade_id) || 'None'}`);
      afterParts.push(`Grade: ${termName(draft.grade_id) || 'None'}`);
    }
    if (!sameArr(draft.label_ids, p.label_ids ?? [])) {
      patch.label_ids = draft.label_ids;
      patch.label_op = 'replace';
      changes.push('Labels');
      beforeParts.push(`Labels: ${(p.label_ids ?? []).map(termName).join(' ') || 'none'}`);
      afterParts.push(`Labels: ${draft.label_ids.map(termName).join(' ') || 'none'}`);
    }
    const cleanSize = draft.size.map((s) => s.trim()).filter(Boolean);
    if (!sameArr(cleanSize, p.size ?? [])) {
      patch.size = cleanSize;
      changes.push('Size');
      beforeParts.push(`Size: ${(p.size ?? []).join(' × ') || '—'}`);
      afterParts.push(`Size: ${cleanSize.join(' × ') || '—'}`);
    }
    if (draft.brand_id !== p.brand_id) {
      patch.brand_id = draft.brand_id;
      if (draft.brand_id == null) patch.clear_brand = true;
      changes.push('Brand');
      beforeParts.push(`Brand: ${termName(p.brand_id) || 'none'}`);
      afterParts.push(`Brand: ${termName(draft.brand_id) || 'none'}`);
    }
    if (!sameArr(draft.mark_ids, p.mark_ids ?? [])) {
      patch.mark_ids = draft.mark_ids;
      changes.push('Mark');
      beforeParts.push(`Mark: ${(p.mark_ids ?? []).map(termName).join(' ') || 'none'}`);
      afterParts.push(`Mark: ${draft.mark_ids.map(termName).join(' ') || 'none'}`);
    }
  }

  if (draft.unit !== p.unit) {
    patch.unit = draft.unit;
    changes.push('Unit');
    beforeParts.push(`Unit: ${p.unit}`);
    afterParts.push(`Unit: ${draft.unit}`);
  }

  const origWeight = p.weight_kg ?? null;
  if (parsedW.value !== origWeight || draft.apply_weight_to_family) {
    patch.weight_kg = parsedW.value;
    if (parsedW.value == null) patch.clear_weight = true;
    if (draft.apply_weight_to_family) patch.apply_weight_to_family = true;
    changes.push(draft.apply_weight_to_family ? 'Weight (Family)' : 'Weight');
    beforeParts.push(`Wt: ${origWeight == null ? 'unset' : `${formatWeightKg(origWeight)} kg`}`);
    afterParts.push(
      `Wt: ${parsedW.value == null ? 'unset' : `${formatWeightKg(parsedW.value)} kg`}${
        draft.apply_weight_to_family ? ' -> All Grades' : ''
      }`,
    );
  }

  if (parsedMin.value !== Number(p.min_stock ?? 0)) {
    patch.min_stock = parsedMin.value;
    changes.push('Min Stock');
    beforeParts.push(`Min: ${formatPlainNum(p.min_stock)}`);
    afterParts.push(`Min: ${formatPlainNum(parsedMin.value)}`);
  }

  if (draft.is_active !== p.is_active) {
    patch.is_active = draft.is_active;
    changes.push('Active');
    beforeParts.push(`Active: ${p.is_active ? 'YES' : 'NO'}`);
    afterParts.push(`Active: ${draft.is_active ? 'YES' : 'NO'}`);
  }

  return {
    patch: changes.length ? patch : null,
    changes,
    before: beforeParts.join(' · '),
    after: afterParts.join(' · '),
    error: null,
  };
}

type CellEditorState =
  | { productId: string; field: 'category' | 'grade' | 'label' | 'brand' | 'mark' | 'unit' | 'size' }
  | null;

type ColFocusKey = 'barcode' | 'weight_kg' | 'min_stock';

export function CatalogWeightGrid({
  products,
  stockByProductId,
  lowStockProductIds,
  data,
  dict,
  drafts,
  setDrafts,
  onFilteredIdsChange,
  onBanner,
}: {
  products: Product[];
  stockByProductId: Map<string, number>;
  lowStockProductIds: Set<string>;
  data: RecognitionData;
  dict: Dictionary;
  drafts: Map<string, ProductCellDraft>;
  setDrafts: (next: Map<string, ProductCellDraft>) => void;
  onFilteredIdsChange?: (filtered: Product[]) => void;
  onBanner: (banner: { ok: boolean; text: string } | null) => void;
}) {
  const [search, setSearch] = useState('');
  const [catFilter, setCatFilter] = useState<string | null>(null);
  const [gradeFilter, setGradeFilter] = useState<string | null>(null);
  const [labelFilter, setLabelFilter] = useState<string | null>(null);
  const [brandFilter, setBrandFilter] = useState<string | null>(null);
  const [unitFilter, setUnitFilter] = useState<string | null>(null);
  const [missingWeightOnly, setMissingWeightOnly] = useState(false);
  const [lowStockOnly, setLowStockOnly] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'archived'>('active');
  const [page, setPage] = useState(0);
  const pageSize = 75;

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [cellModal, setCellModal] = useState<CellEditorState>(null);

  // Massive Label Edit state
  const [bulkLabelOp, setBulkLabelOp] = useState<LabelBulkOp>('add');
  const [bulkLabelIds, setBulkLabelIds] = useState<string[]>([]);
  const [overflowNotice, setOverflowNotice] = useState<string[] | null>(null);

  // Massive Weight Edit state
  const [bulkWeightText, setBulkWeightText] = useState('');
  const [bulkWeightFamily, setBulkWeightFamily] = useState(true);

  // Bulk Catalog field state
  const [bulkBrandId, setBulkBrandId] = useState<string>('__keep__');
  const [bulkUnit, setBulkUnit] = useState<string>('__keep__');
  const [bulkActive, setBulkActive] = useState<'__keep__' | 'yes' | 'no'>('__keep__');
  const [bulkMinText, setBulkMinText] = useState('');

  const inputRefs = useRef<Map<string, ComponentRef<typeof TextInput>>>(new Map());

  const grades = useMemo(
    () => data.terms.filter((t) => t.kind === 'grade').sort((a, b) => a.name.localeCompare(b.name)),
    [data.terms],
  );
  const labels = useMemo(
    () => data.terms.filter((t) => t.kind === 'label').sort((a, b) => a.name.localeCompare(b.name)),
    [data.terms],
  );
  const brands = useMemo(
    () => data.terms.filter((t) => t.kind === 'brand').sort((a, b) => a.name.localeCompare(b.name)),
    [data.terms],
  );
  const marks = useMemo(
    () => data.terms.filter((t) => t.kind === 'mark').sort((a, b) => a.name.localeCompare(b.name)),
    [data.terms],
  );

  const termName = (id: string | null) => (id ? (dict.termById.get(id)?.name ?? '') : '');
  const catName = (id: string | null) => (id ? (dict.categoryById.get(id)?.name ?? '') : 'Uncategorized');

  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const effectiveRow = (p: Product): ProductCellDraft => drafts.get(p.id) ?? productToDraft(p);

  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);

  const filtered = useMemo(() => {
    const out = products.filter((p) => {
      const eff = drafts.get(p.id);
      const isAct = eff ? eff.is_active : p.is_active;
      const catId = eff ? eff.category_id : p.category_id;
      const gradeId = eff ? eff.grade_id : p.grade_id;
      const brandId = eff ? eff.brand_id : p.brand_id;
      const labelIds = eff ? eff.label_ids : (p.label_ids ?? []);
      const unit = eff ? eff.unit : p.unit;
      const wKg = eff ? (parseOptionalNonNegNumber(eff.weight_kg).ok ? parseOptionalNonNegNumber(eff.weight_kg) : null) : null;
      const weightVal = eff ? (wKg && wKg.ok ? wKg.value : p.weight_kg) : p.weight_kg;

      if (statusFilter === 'active' && !isAct) return false;
      if (statusFilter === 'archived' && isAct) return false;
      if (catFilter && catId !== catFilter) return false;
      if (gradeFilter && (gradeFilter === '__none__' ? gradeId != null : gradeId !== gradeFilter)) return false;
      if (labelFilter && !labelIds.includes(labelFilter)) return false;
      if (brandFilter && (brandFilter === '__none__' ? brandId != null : brandId !== brandFilter)) return false;
      if (unitFilter && unit !== unitFilter) return false;
      if (missingWeightOnly && !isMissingWeight({ weight_kg: weightVal, unit })) return false;
      if (lowStockOnly && !lowStockProductIds.has(p.id)) return false;

      if (words.length) {
        const preview = eff ? previewUpdatedProductName(p, eff, dict) : p.name;
        const hay = `${preview} ${p.barcode} ${eff?.barcode ?? ''}`.toLowerCase();
        if (!words.every((w) => hay.includes(w))) return false;
      }
      return true;
    });
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }, [
    products,
    drafts,
    statusFilter,
    catFilter,
    gradeFilter,
    labelFilter,
    brandFilter,
    unitFilter,
    missingWeightOnly,
    lowStockOnly,
    lowStockProductIds,
    words,
    dict,
  ]);

  useEffect(() => {
    onFilteredIdsChange?.(filtered);
  }, [filtered, onFilteredIdsChange]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = filtered.slice(safePage * pageSize, (safePage + 1) * pageSize);

  // Executive KPIs across filtered items
  const kpis = useMemo(() => {
    let totalUnits = 0;
    let totalWeight = 0;
    let missingWeight = 0;
    for (const p of filtered) {
      const eff = drafts.get(p.id);
      const unit = eff ? eff.unit : p.unit;
      const parsedW = eff ? parseOptionalNonNegNumber(eff.weight_kg) : null;
      const wVal = eff && parsedW?.ok ? parsedW.value : p.weight_kg;
      const qty = stockByProductId.get(p.id) ?? 0;
      totalUnits += qty;
      totalWeight += totalWeightKg(qty, { weight_kg: wVal, unit });
      if (isMissingWeight({ weight_kg: wVal, unit })) missingWeight++;
    }
    return { totalUnits, totalWeight, missingWeight };
  }, [filtered, drafts, stockByProductId]);

  function updateDraft(product: Product, updater: (cur: ProductCellDraft) => ProductCellDraft) {
    const nextMap = new Map(drafts);
    const cur = nextMap.get(product.id) ?? productToDraft(product);
    const updated = updater(cur);
    const { patch } = diffProductDraft(product, updated, dict);
    if (!patch) nextMap.delete(product.id);
    else nextMap.set(product.id, updated);
    setDrafts(nextMap);
  }

  function toggleSelected(id: string) {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedIds(next);
  }

  function focusNextRow(currentIdx: number, col: ColFocusKey) {
    const next = pageRows[currentIdx + 1];
    if (!next) return;
    inputRefs.current.get(`${next.id}:${col}`)?.focus();
  }

  // Massive Label Edit with overflow guard (> 3 labels flagged clearly)
  function stageMassiveLabels() {
    if (!selectedIds.size) {
      onBanner({ ok: false, text: 'Select at least 1 item checkbox first.' });
      return;
    }
    if (bulkLabelOp !== 'replace' && !bulkLabelIds.length) {
      onBanner({ ok: false, text: 'Pick one or more labels to add or remove.' });
      return;
    }
    const overflows: string[] = [];
    const nextMap = new Map(drafts);
    let staged = 0;

    for (const id of selectedIds) {
      const p = productById.get(id);
      if (!p || !p.structured) continue;
      const cur = nextMap.get(id) ?? productToDraft(p);
      const res = applyBulkLabelOp(cur.label_ids, bulkLabelIds, bulkLabelOp);
      if (res.overflow) {
        overflows.push(`${p.name} (would have ${res.nextIds.length} labels)`);
        continue;
      }
      if (res.changed) {
        const updated: ProductCellDraft = { ...cur, label_ids: res.nextIds };
        const diff = diffProductDraft(p, updated, dict);
        if (diff.patch) {
          nextMap.set(id, updated);
          staged++;
        } else {
          nextMap.delete(id);
        }
      }
    }

    setDrafts(nextMap);
    if (overflows.length > 0) {
      setOverflowNotice(overflows);
      onBanner({
        ok: false,
        text: `${overflows.length} SKU(s) skipped because adding labels would exceed the 3-label limit. Staged ${staged} valid row(s).`,
      });
    } else {
      setOverflowNotice(null);
      onBanner({ ok: true, text: `Staged label edits for ${staged} SKU(s). Click Review & Save at top right when ready.` });
    }
  }

  // Massive Weight Edit + Apply to Family across Grades (None / A / B / C)
  function stageMassiveWeight(applyFamilyOverride?: boolean) {
    if (!selectedIds.size) {
      onBanner({ ok: false, text: 'Select at least 1 item checkbox first.' });
      return;
    }
    const parsed = parseOptionalNonNegNumber(bulkWeightText);
    if (!parsed.ok) {
      onBanner({ ok: false, text: `Weight / Unit (KG): ${parsed.error}` });
      return;
    }
    const withFamily = applyFamilyOverride ?? bulkWeightFamily;
    const nextMap = new Map(drafts);
    const seenFamilies = new Set<string>();
    let staged = 0;
    let familyCount = 0;

    for (const id of selectedIds) {
      const p = productById.get(id);
      if (!p) continue;
      const cur = nextMap.get(id) ?? productToDraft(p);
      const updated: ProductCellDraft = {
        ...cur,
        weight_kg: parsed.value != null ? formatWeightKg(parsed.value) : '',
        apply_weight_to_family: withFamily && p.structured,
      };
      nextMap.set(id, updated);
      staged++;

      if (withFamily && p.structured) {
        const fk = familyKey(p);
        if (!seenFamilies.has(fk)) {
          seenFamilies.add(fk);
          for (const sibId of familySiblingIds(p, products)) {
            if (sibId === id) continue;
            const sib = productById.get(sibId);
            if (!sib) continue;
            const sibCur = nextMap.get(sibId) ?? productToDraft(sib);
            nextMap.set(sibId, {
              ...sibCur,
              weight_kg: parsed.value != null ? formatWeightKg(parsed.value) : '',
              apply_weight_to_family: true,
            });
            familyCount++;
          }
        }
      }
    }

    setDrafts(nextMap);
    onBanner({
      ok: true,
      text: `Staged weight ${parsed.value ?? 'cleared'} for ${staged} selected SKU(s)${
        familyCount ? ` + propagated to ${familyCount} sibling grade SKU(s)` : ''
      }.`,
    });
  }

  function applyWeightToFamilyForRow(p: Product) {
    const cur = effectiveRow(p);
    const parsed = parseOptionalNonNegNumber(cur.weight_kg);
    if (!parsed.ok || parsed.value == null) {
      onBanner({ ok: false, text: `Enter a Weight / Unit (KG) on "${p.name}" first before applying to all grades.` });
      return;
    }
    const sibIds = familySiblingIds(p, products);
    const nextMap = new Map(drafts);
    for (const sibId of sibIds) {
      const sib = productById.get(sibId);
      if (!sib) continue;
      const sCur = nextMap.get(sibId) ?? productToDraft(sib);
      nextMap.set(sibId, {
        ...sCur,
        weight_kg: formatWeightKg(parsed.value),
        apply_weight_to_family: true,
      });
    }
    setDrafts(nextMap);
    onBanner({
      ok: true,
      text: `Propagated ${formatWeightKg(parsed.value)} kg across ${sibIds.length} grade variant(s) of "${p.name}".`,
    });
  }

  function stageBulkCatalogAttributes() {
    if (!selectedIds.size) {
      onBanner({ ok: false, text: 'Select at least 1 item checkbox first.' });
      return;
    }
    const parsedMin = bulkMinText.trim() ? parseOptionalNonNegNumber(bulkMinText) : null;
    if (parsedMin && (!parsedMin.ok || parsedMin.value == null)) {
      onBanner({ ok: false, text: 'Min Stock must be 0 or more.' });
      return;
    }
    const nextMap = new Map(drafts);
    let count = 0;
    for (const id of selectedIds) {
      const p = productById.get(id);
      if (!p) continue;
      const cur = nextMap.get(id) ?? productToDraft(p);
      const next: ProductCellDraft = {
        ...cur,
        ...(bulkBrandId !== '__keep__' && p.structured
          ? { brand_id: bulkBrandId === '__none__' ? null : bulkBrandId }
          : {}),
        ...(bulkUnit !== '__keep__' ? { unit: bulkUnit } : {}),
        ...(bulkActive !== '__keep__' ? { is_active: bulkActive === 'yes' } : {}),
        ...(parsedMin && parsedMin.ok && parsedMin.value != null
          ? { min_stock: formatPlainNum(parsedMin.value) }
          : {}),
      };
      const diff = diffProductDraft(p, next, dict);
      if (diff.patch) {
        nextMap.set(id, next);
        count++;
      } else {
        nextMap.delete(id);
      }
    }
    setDrafts(nextMap);
    onBanner({ ok: true, text: `Staged bulk attribute updates for ${count} SKU(s).` });
  }

  const activeModalProduct = cellModal ? productById.get(cellModal.productId) ?? null : null;
  const activeModalDraft = activeModalProduct ? effectiveRow(activeModalProduct) : null;

  return (
    <View style={{ gap: 12 }}>
      {/* Multi-Filter & Stats Bar */}
      <Card style={{ gap: 10 }}>
        <View style={[styles.row, { flexWrap: 'wrap', gap: 10, alignItems: 'center' }]}>
          <TextInput
            style={[styles.input, { flex: 1, minWidth: 280 }]}
            placeholder="Search Code, Name, Label, Brand, or Size (e.g. plat 10mm ss400 kp)"
            placeholderTextColor={colors.muted}
            value={search}
            onChangeText={(t) => {
              setSearch(t);
              setPage(0);
            }}
          />
          <Chip
            label={statusFilter === 'active' ? 'Status: Active' : statusFilter === 'archived' ? 'Status: Archived' : 'Status: All'}
            active
            onPress={() => {
              setStatusFilter((s) => (s === 'active' ? 'all' : s === 'all' ? 'archived' : 'active'));
              setPage(0);
            }}
          />
          <Chip
            label={`Missing Weight Only (${kpis.missingWeight})`}
            active={missingWeightOnly}
            color={colors.warn}
            onPress={() => {
              setMissingWeightOnly((v) => !v);
              setPage(0);
            }}
          />
          <Chip
            label="Low Stock Only"
            active={lowStockOnly}
            color={colors.out}
            onPress={() => {
              setLowStockOnly((v) => !v);
              setPage(0);
            }}
          />
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ gap: 8, alignItems: 'center' }}>
          <Text style={styles.label}>Category:</Text>
          <Chip label="All" active={catFilter === null} onPress={() => { setCatFilter(null); setPage(0); }} />
          {data.categories.map((c) => (
            <Chip
              key={c.id}
              label={c.name}
              active={catFilter === c.id}
              onPress={() => { setCatFilter(catFilter === c.id ? null : c.id); setPage(0); }}
            />
          ))}
        </ScrollView>

        <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ gap: 8, alignItems: 'center' }}>
          <Text style={styles.label}>Label:</Text>
          <Chip label="All" active={labelFilter === null} onPress={() => { setLabelFilter(null); setPage(0); }} />
          {labels.map((l) => (
            <Chip
              key={l.id}
              label={l.name}
              active={labelFilter === l.id}
              onPress={() => { setLabelFilter(labelFilter === l.id ? null : l.id); setPage(0); }}
            />
          ))}
          <Text style={[styles.label, { marginLeft: 10 }]}>Grade:</Text>
          <Chip label="All" active={gradeFilter === null} onPress={() => { setGradeFilter(null); setPage(0); }} />
          {grades.map((g) => (
            <Chip
              key={g.id}
              label={g.name}
              active={gradeFilter === g.id}
              onPress={() => { setGradeFilter(gradeFilter === g.id ? null : g.id); setPage(0); }}
            />
          ))}
          <Text style={[styles.label, { marginLeft: 10 }]}>Brand:</Text>
          <Chip label="All" active={brandFilter === null} onPress={() => { setBrandFilter(null); setPage(0); }} />
          {brands.map((b) => (
            <Chip
              key={b.id}
              label={b.name}
              active={brandFilter === b.id}
              onPress={() => { setBrandFilter(brandFilter === b.id ? null : b.id); setPage(0); }}
            />
          ))}
          <Text style={[styles.label, { marginLeft: 10 }]}>Unit:</Text>
          <Chip label="All" active={unitFilter === null} onPress={() => { setUnitFilter(null); setPage(0); }} />
          {UNITS.map((u) => (
            <Chip
              key={u}
              label={u}
              active={unitFilter === u}
              onPress={() => { setUnitFilter(unitFilter === u ? null : u); setPage(0); }}
            />
          ))}
        </ScrollView>

        <View style={[styles.row, { flexWrap: 'wrap', justifyContent: 'space-between', paddingTop: 4, borderTopWidth: 1, borderTopColor: colors.border }]}>
          <Text style={styles.muted}>
            Showing <Text style={{ color: colors.text, fontWeight: '800' }}>{filtered.length}</Text> SKUs · Total On-Hand:{' '}
            <Text style={{ color: colors.text, fontWeight: '800' }}>{formatPlainNum(kpis.totalUnits)}</Text> · Total Weight:{' '}
            <Text style={{ color: colors.primary, fontWeight: '800' }}>
              {formatWeightKg(kpis.totalWeight) || '0'} KG ({formatWeightKg(kpis.totalWeight / 1000) || '0'} Tons)
            </Text>
          </Text>
          <View style={styles.chipRow}>
            <Chip
              label={`Select All Filtered (${filtered.length})`}
              active={false}
              onPress={() => setSelectedIds(new Set(filtered.map((p) => p.id)))}
            />
            <Chip
              label={`Select Page (${pageRows.length})`}
              active={false}
              onPress={() => setSelectedIds(new Set(pageRows.map((p) => p.id)))}
            />
            {selectedIds.size > 0 && (
              <Chip label={`Clear Checked (${selectedIds.size})`} active={false} onPress={() => setSelectedIds(new Set())} />
            )}
          </View>
        </View>
      </Card>

      {/* Bulk Action Toolbar for Checked Rows */}
      <Card style={{ gap: 10, borderColor: selectedIds.size > 0 ? colors.primary : colors.border }}>
        <View style={[styles.row, { justifyContent: 'space-between', flexWrap: 'wrap' }]}>
          <Text style={styles.title}>
            Bulk Action Toolbar ({selectedIds.size} item{selectedIds.size === 1 ? '' : 's'} checked)
          </Text>
          <Text style={styles.muted}>Changes stage locally as highlighted rows until you Review & Save.</Text>
        </View>

        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
          {/* Massive Label Editor */}
          <View style={{ flex: 1.4, minWidth: 320, backgroundColor: colors.bg, borderRadius: 10, padding: 10, gap: 8 }}>
            <View style={[styles.row, { justifyContent: 'space-between' }]}>
              <Text style={styles.label}>Massive Label Edit (max 3 / SKU)</Text>
              <View style={styles.chipRow}>
                {(['add', 'remove', 'replace'] as LabelBulkOp[]).map((op) => (
                  <Chip
                    key={op}
                    label={op === 'add' ? 'Add' : op === 'remove' ? 'Remove' : 'Replace'}
                    active={bulkLabelOp === op}
                    onPress={() => setBulkLabelOp(op)}
                  />
                ))}
              </View>
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ gap: 6 }}>
              {labels.map((l) => {
                const picked = bulkLabelIds.includes(l.id);
                return (
                  <Chip
                    key={l.id}
                    label={l.name}
                    active={picked}
                    onPress={() => {
                      setBulkLabelIds((prev) =>
                        prev.includes(l.id) ? prev.filter((x) => x !== l.id) : [...prev, l.id],
                      );
                    }}
                  />
                );
              })}
            </ScrollView>
            <View style={[styles.row, { justifyContent: 'flex-end' }]}>
              <Button
                title={`Stage Label ${bulkLabelOp.toUpperCase()} (${selectedIds.size})`}
                variant="outline"
                disabled={selectedIds.size === 0}
                onPress={stageMassiveLabels}
              />
            </View>
          </View>

          {/* Massive Weight Editor */}
          <View style={{ flex: 1, minWidth: 280, backgroundColor: colors.bg, borderRadius: 10, padding: 10, gap: 8 }}>
            <Text style={styles.label}>Massive Weight / Unit (KG)</Text>
            <View style={[styles.row, { alignItems: 'center' }]}>
              <TextInput
                style={[styles.input, { flex: 1, backgroundColor: colors.card }]}
                placeholder="KG per 1 item (blank clears)"
                placeholderTextColor={colors.muted}
                value={bulkWeightText}
                onChangeText={setBulkWeightText}
                keyboardType="decimal-pad"
              />
              <Button
                title="Stage Weight"
                variant="outline"
                disabled={selectedIds.size === 0}
                onPress={() => stageMassiveWeight()}
              />
            </View>
            <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
              <Text style={[styles.muted, { flex: 1 }]}>Also propagate across all grades (None / A / B / C) in family</Text>
              <Switch value={bulkWeightFamily} onValueChange={setBulkWeightFamily} />
            </View>
          </View>

          {/* Bulk Catalog Attributes */}
          <View style={{ flex: 1.2, minWidth: 300, backgroundColor: colors.bg, borderRadius: 10, padding: 10, gap: 8 }}>
            <Text style={styles.label}>Bulk Catalog Attributes</Text>
            <View style={[styles.row, { flexWrap: 'wrap', gap: 6 }]}>
              <Chip
                label={
                  bulkBrandId === '__keep__'
                    ? 'Brand: Keep'
                    : bulkBrandId === '__none__'
                      ? 'Brand: Clear'
                      : `Brand: ${termName(bulkBrandId)}`
                }
                active={bulkBrandId !== '__keep__'}
                onPress={() => {
                  const ids = ['__keep__', '__none__', ...brands.map((b) => b.id)];
                  setBulkBrandId(ids[(ids.indexOf(bulkBrandId) + 1) % ids.length]);
                }}
              />
              <Chip
                label={bulkUnit === '__keep__' ? 'Unit: Keep' : `Unit: ${bulkUnit}`}
                active={bulkUnit !== '__keep__'}
                onPress={() => {
                  const list = ['__keep__', ...UNITS];
                  setBulkUnit(list[(list.indexOf(bulkUnit) + 1) % list.length]);
                }}
              />
              <Chip
                label={bulkActive === '__keep__' ? 'Active: Keep' : bulkActive === 'yes' ? 'Set Active' : 'Set Archived'}
                active={bulkActive !== '__keep__'}
                onPress={() =>
                  setBulkActive((v) => (v === '__keep__' ? 'yes' : v === 'yes' ? 'no' : '__keep__'))
                }
              />
              <TextInput
                style={[styles.input, { width: 95, backgroundColor: colors.card, paddingVertical: 6 }]}
                placeholder="Min Stock"
                placeholderTextColor={colors.muted}
                value={bulkMinText}
                onChangeText={setBulkMinText}
                keyboardType="decimal-pad"
              />
            </View>
            <View style={[styles.row, { justifyContent: 'flex-end' }]}>
              <Button
                title={`Apply Attributes (${selectedIds.size})`}
                variant="outline"
                disabled={selectedIds.size === 0}
                onPress={stageBulkCatalogAttributes}
              />
            </View>
          </View>
        </View>

        {overflowNotice && overflowNotice.length > 0 && (
          <View style={{ backgroundColor: '#FEF3C7', borderRadius: 8, padding: 10, borderWidth: 1, borderColor: colors.warn }}>
            <Text style={{ color: '#92400E', fontWeight: '700' }}>
              Skipped {overflowNotice.length} row(s) that would exceed 3 labels: {overflowNotice.slice(0, 6).join(' · ')}
              {overflowNotice.length > 6 ? ` (+${overflowNotice.length - 6} more)` : ''}
            </Text>
          </View>
        )}
      </Card>

      {/* Full-Width Spreadsheet Grid */}
      <Card style={{ padding: 10, gap: 8 }}>
        <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
          <Text style={styles.muted}>
            Keyboard: Tab = next column · Enter = move down · Esc = revert cell · Click Category / Grade / Labels / Size / Brand / Mark to edit
          </Text>
          {totalPages > 1 && (
            <View style={styles.chipRow}>
              <Chip
                label="‹ Prev"
                active={false}
                onPress={() => setPage(Math.max(0, safePage - 1))}
              />
              <Text style={{ fontWeight: '700', color: colors.text }}>
                Page {safePage + 1} / {totalPages}
              </Text>
              <Chip
                label="Next ›"
                active={false}
                onPress={() => setPage(Math.min(totalPages - 1, safePage + 1))}
              />
            </View>
          )}
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View style={{ minWidth: 1840 }}>
            {/* Sticky Header Row */}
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                paddingVertical: 10,
                paddingHorizontal: 8,
                backgroundColor: colors.bg,
                borderBottomWidth: 2,
                borderBottomColor: colors.border,
                gap: 8,
              }}
            >
              <Text style={[styles.label, { width: 32 }]}>Sel</Text>
              <Text style={[styles.label, { width: 120 }]}>Code / Barcode</Text>
              <Text style={[styles.label, { width: 280 }]}>Live Canonical Name</Text>
              <Text style={[styles.label, { width: 115 }]}>Category</Text>
              <Text style={[styles.label, { width: 70 }]}>Grade</Text>
              <Text style={[styles.label, { width: 190 }]}>Labels (&lt;= 3)</Text>
              <Text style={[styles.label, { width: 150 }]}>Size (&lt;= 5)</Text>
              <Text style={[styles.label, { width: 95 }]}>Brand</Text>
              <Text style={[styles.label, { width: 80 }]}>Mark</Text>
              <Text style={[styles.label, { width: 80 }]}>Unit</Text>
              <Text style={[styles.label, { width: 115 }]}>Weight / Unit (KG)</Text>
              <Text style={[styles.label, { width: 85 }]}>Min Stock</Text>
              <Text style={[styles.label, { width: 65 }]}>Active</Text>
              <Text style={[styles.label, { width: 85, textAlign: 'right' }]}>Stock Qty</Text>
              <Text style={[styles.label, { width: 105, textAlign: 'right' }]}>Total Wt (KG)</Text>
              <Text style={[styles.label, { width: 140 }]}>Row Actions</Text>
            </View>

            {pageRows.map((p, rowIdx) => {
              const eff = effectiveRow(p);
              const dirty = drafts.has(p.id);
              const diff = dirty ? diffProductDraft(p, eff, dict) : null;
              const liveName = previewUpdatedProductName(p, eff, dict);
              const checked = selectedIds.has(p.id);
              const qty = stockByProductId.get(p.id) ?? 0;
              const parsedW = parseOptionalNonNegNumber(eff.weight_kg);
              const effUnitWt = effectiveUnitWeightKg({
                weight_kg: parsedW.ok ? parsedW.value : p.weight_kg,
                unit: eff.unit,
              });
              const rowWeight = qty * effUnitWt;

              return (
                <View
                  key={p.id}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    paddingVertical: 7,
                    paddingHorizontal: 8,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.border,
                    backgroundColor: diff?.error ? '#FEF2F2' : dirty ? '#EFF6FF' : 'transparent',
                    borderLeftWidth: dirty ? 4 : 0,
                    borderLeftColor: diff?.error ? colors.out : colors.primary,
                    gap: 8,
                    opacity: eff.is_active ? 1 : 0.65,
                  }}
                >
                  <Pressable
                    onPress={() => toggleSelected(p.id)}
                    style={{
                      width: 32,
                      height: 28,
                      borderRadius: 6,
                      borderWidth: 1.5,
                      borderColor: checked ? colors.primary : colors.border,
                      backgroundColor: checked ? colors.primary : 'transparent',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Text style={{ color: checked ? colors.primaryText : colors.muted, fontWeight: '800' }}>
                      {checked ? '✓' : ''}
                    </Text>
                  </Pressable>

                  <TextInput
                    ref={(el) => {
                      if (el) inputRefs.current.set(`${p.id}:barcode`, el);
                    }}
                    style={[styles.input, { width: 120, paddingVertical: 5, fontSize: fs(13) }]}
                    value={eff.barcode}
                    onChangeText={(barcode) => updateDraft(p, (c) => ({ ...c, barcode }))}
                    onKeyPress={(e) => {
                      if (e.nativeEvent.key === 'Enter') focusNextRow(rowIdx, 'barcode');
                      else if (e.nativeEvent.key === 'Escape') updateDraft(p, (c) => ({ ...c, barcode: p.barcode }));
                    }}
                  />

                  <View style={{ width: 280, gap: 2 }}>
                    <Text style={{ color: colors.text, fontWeight: '700', fontSize: fs(13) }} numberOfLines={2}>
                      {liveName}
                    </Text>
                    {!!diff?.error && <Text style={{ color: colors.out, fontSize: fs(11), fontWeight: '700' }}>{diff.error}</Text>}
                    {!diff?.error && liveName !== p.name && (
                      <Text style={{ color: colors.primary, fontSize: fs(11) }} numberOfLines={1}>
                        Was: {p.name}
                      </Text>
                    )}
                  </View>

                  <Pressable
                    onPress={() => p.structured && setCellModal({ productId: p.id, field: 'category' })}
                    style={{
                      width: 115,
                      paddingVertical: 6,
                      paddingHorizontal: 8,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.card,
                    }}
                  >
                    <Text style={{ color: colors.text, fontSize: fs(12) }} numberOfLines={1}>
                      {catName(eff.category_id)}
                    </Text>
                  </Pressable>

                  <Pressable
                    onPress={() => p.structured && setCellModal({ productId: p.id, field: 'grade' })}
                    style={{
                      width: 70,
                      paddingVertical: 6,
                      paddingHorizontal: 8,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.card,
                    }}
                  >
                    <Text style={{ color: colors.text, fontWeight: '700', fontSize: fs(12), textAlign: 'center' }} numberOfLines={1}>
                      {termName(eff.grade_id) || '—'}
                    </Text>
                  </Pressable>

                  <Pressable
                    onPress={() => p.structured && setCellModal({ productId: p.id, field: 'label' })}
                    style={{
                      width: 190,
                      flexDirection: 'row',
                      flexWrap: 'wrap',
                      gap: 4,
                      padding: 4,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.card,
                      minHeight: 30,
                      alignItems: 'center',
                    }}
                  >
                    {eff.label_ids.length ? (
                      eff.label_ids.map((id) => (
                        <Text
                          key={id}
                          style={{
                            fontSize: fs(11),
                            fontWeight: '700',
                            color: colors.primary,
                            backgroundColor: colors.bg,
                            paddingHorizontal: 6,
                            paddingVertical: 2,
                            borderRadius: 5,
                          }}
                        >
                          {termName(id)}
                        </Text>
                      ))
                    ) : (
                      <Text style={{ color: colors.muted, fontSize: fs(11) }}>+ Labels</Text>
                    )}
                  </Pressable>

                  <Pressable
                    onPress={() => p.structured && setCellModal({ productId: p.id, field: 'size' })}
                    style={{
                      width: 150,
                      paddingVertical: 6,
                      paddingHorizontal: 8,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.card,
                    }}
                  >
                    <Text style={{ color: colors.text, fontSize: fs(12) }} numberOfLines={1}>
                      {eff.size.join(' × ') || '—'}
                    </Text>
                  </Pressable>

                  <Pressable
                    onPress={() => p.structured && setCellModal({ productId: p.id, field: 'brand' })}
                    style={{
                      width: 95,
                      paddingVertical: 6,
                      paddingHorizontal: 8,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.card,
                    }}
                  >
                    <Text style={{ color: colors.text, fontSize: fs(12) }} numberOfLines={1}>
                      {termName(eff.brand_id) || '—'}
                    </Text>
                  </Pressable>

                  <Pressable
                    onPress={() => p.structured && setCellModal({ productId: p.id, field: 'mark' })}
                    style={{
                      width: 80,
                      paddingVertical: 6,
                      paddingHorizontal: 8,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.card,
                    }}
                  >
                    <Text style={{ color: colors.text, fontSize: fs(12) }} numberOfLines={1}>
                      {eff.mark_ids.map(termName).join(' ') || '—'}
                    </Text>
                  </Pressable>

                  <Pressable
                    onPress={() => setCellModal({ productId: p.id, field: 'unit' })}
                    style={{
                      width: 80,
                      paddingVertical: 6,
                      paddingHorizontal: 8,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.card,
                    }}
                  >
                    <Text style={{ color: colors.text, fontSize: fs(12), textAlign: 'center' }}>{eff.unit}</Text>
                  </Pressable>

                  <TextInput
                    ref={(el) => {
                      if (el) inputRefs.current.set(`${p.id}:weight_kg`, el);
                    }}
                    style={[
                      styles.input,
                      {
                        width: 115,
                        paddingVertical: 5,
                        fontSize: fs(13),
                        textAlign: 'right',
                        borderColor: !parsedW.ok ? colors.out : eff.apply_weight_to_family ? colors.primary : colors.border,
                      },
                    ]}
                    placeholder={eff.unit === 'KG' ? '1' : 'kg/unit'}
                    placeholderTextColor={colors.muted}
                    value={eff.weight_kg}
                    keyboardType="decimal-pad"
                    onChangeText={(weight_kg) => updateDraft(p, (c) => ({ ...c, weight_kg }))}
                    onKeyPress={(e) => {
                      if (e.nativeEvent.key === 'Enter') focusNextRow(rowIdx, 'weight_kg');
                      else if (e.nativeEvent.key === 'Escape') {
                        updateDraft(p, (c) => ({
                          ...c,
                          weight_kg: p.weight_kg != null ? formatWeightKg(p.weight_kg) : '',
                          apply_weight_to_family: false,
                        }));
                      }
                    }}
                  />

                  <TextInput
                    ref={(el) => {
                      if (el) inputRefs.current.set(`${p.id}:min_stock`, el);
                    }}
                    style={[styles.input, { width: 85, paddingVertical: 5, fontSize: fs(13), textAlign: 'right' }]}
                    value={eff.min_stock}
                    keyboardType="decimal-pad"
                    onChangeText={(min_stock) => updateDraft(p, (c) => ({ ...c, min_stock }))}
                    onKeyPress={(e) => {
                      if (e.nativeEvent.key === 'Enter') focusNextRow(rowIdx, 'min_stock');
                      else if (e.nativeEvent.key === 'Escape') {
                        updateDraft(p, (c) => ({ ...c, min_stock: formatPlainNum(Number(p.min_stock ?? 0)) }));
                      }
                    }}
                  />

                  <View style={{ width: 65, alignItems: 'center' }}>
                    <Chip
                      label={eff.is_active ? 'YES' : 'NO'}
                      active={eff.is_active}
                      color={eff.is_active ? colors.in : colors.muted}
                      onPress={() => updateDraft(p, (c) => ({ ...c, is_active: !c.is_active }))}
                    />
                  </View>

                  <Text style={{ width: 85, textAlign: 'right', fontWeight: '700', color: qty === 0 ? colors.out : colors.text }}>
                    {formatPlainNum(qty)}
                  </Text>

                  <Text style={{ width: 105, textAlign: 'right', fontWeight: '700', color: effUnitWt > 0 ? colors.primary : colors.muted }}>
                    {effUnitWt > 0 ? formatWeightKg(rowWeight) || '0' : '—'}
                  </Text>

                  <View style={{ width: 140, flexDirection: 'row', gap: 6 }}>
                    {p.structured && (
                      <Chip
                        label="All Grades"
                        active={!!eff.apply_weight_to_family}
                        color={colors.primary}
                        onPress={() => applyWeightToFamilyForRow(p)}
                      />
                    )}
                    {dirty && (
                      <Chip
                        label="Undo"
                        active={false}
                        color={colors.out}
                        onPress={() => {
                          const m = new Map(drafts);
                          m.delete(p.id);
                          setDrafts(m);
                        }}
                      />
                    )}
                  </View>
                </View>
              );
            })}
          </View>
        </ScrollView>
      </Card>

      {/* Cell Picker Modal for Labels (<= 3), Category, Grade, Size (<= 5), Brand, Mark, Unit */}
      <Modal visible={!!cellModal && !!activeModalProduct} transparent animationType="fade" onRequestClose={() => setCellModal(null)}>
        <Pressable
          onPress={() => setCellModal(null)}
          style={{
            flex: 1,
            backgroundColor: 'rgba(15, 23, 42, 0.5)',
            justifyContent: 'center',
            alignItems: 'center',
            padding: 20,
          }}
        >
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              maxWidth: 520,
              maxHeight: '80%',
              backgroundColor: colors.card,
              borderRadius: 14,
              borderWidth: 1,
              borderColor: colors.border,
              padding: 18,
              gap: 12,
            }}
          >
            {activeModalProduct && activeModalDraft && cellModal && (
              <>
                <Text style={styles.title}>
                  Edit {cellModal.field.toUpperCase()} — {activeModalProduct.name}
                </Text>

                <ScrollView style={{ maxHeight: 380 }} contentContainerStyle={{ gap: 10 }}>
                  {cellModal.field === 'category' && (
                    <View style={styles.chipRow}>
                      {data.categories.map((c) => (
                        <Chip
                          key={c.id}
                          label={c.name}
                          active={activeModalDraft.category_id === c.id}
                          onPress={() => {
                            updateDraft(activeModalProduct, (d) => ({ ...d, category_id: c.id }));
                            setCellModal(null);
                          }}
                        />
                      ))}
                    </View>
                  )}

                  {cellModal.field === 'grade' && (
                    <View style={styles.chipRow}>
                      <Chip
                        label="None"
                        active={activeModalDraft.grade_id === null}
                        onPress={() => {
                          updateDraft(activeModalProduct, (d) => ({ ...d, grade_id: null }));
                          setCellModal(null);
                        }}
                      />
                      {grades.map((g) => (
                        <Chip
                          key={g.id}
                          label={g.name}
                          active={activeModalDraft.grade_id === g.id}
                          onPress={() => {
                            updateDraft(activeModalProduct, (d) => ({ ...d, grade_id: g.id }));
                            setCellModal(null);
                          }}
                        />
                      ))}
                    </View>
                  )}

                  {cellModal.field === 'label' && (
                    <View style={{ gap: 8 }}>
                      <Text style={styles.muted}>Pick up to 3 labels (currently {activeModalDraft.label_ids.length} / 3):</Text>
                      <View style={styles.chipRow}>
                        {labels.map((l) => {
                          const has = activeModalDraft.label_ids.includes(l.id);
                          return (
                            <Chip
                              key={l.id}
                              label={l.name}
                              active={has}
                              onPress={() => {
                                if (!has && activeModalDraft.label_ids.length >= 3) {
                                  onBanner({ ok: false, text: 'At most 3 labels per item allowed. Uncheck one first.' });
                                  return;
                                }
                                updateDraft(activeModalProduct, (d) => ({
                                  ...d,
                                  label_ids: has ? d.label_ids.filter((x) => x !== l.id) : [...d.label_ids, l.id],
                                }));
                              }}
                            />
                          );
                        })}
                      </View>
                    </View>
                  )}

                  {cellModal.field === 'brand' && (
                    <View style={styles.chipRow}>
                      <Chip
                        label="None"
                        active={activeModalDraft.brand_id === null}
                        onPress={() => {
                          updateDraft(activeModalProduct, (d) => ({ ...d, brand_id: null }));
                          setCellModal(null);
                        }}
                      />
                      {brands.map((b) => (
                        <Chip
                          key={b.id}
                          label={b.name}
                          active={activeModalDraft.brand_id === b.id}
                          onPress={() => {
                            updateDraft(activeModalProduct, (d) => ({ ...d, brand_id: b.id }));
                            setCellModal(null);
                          }}
                        />
                      ))}
                    </View>
                  )}

                  {cellModal.field === 'mark' && (
                    <View style={{ gap: 8 }}>
                      <Text style={styles.muted}>Pick up to 3 marks:</Text>
                      <View style={styles.chipRow}>
                        {marks.map((m) => {
                          const has = activeModalDraft.mark_ids.includes(m.id);
                          return (
                            <Chip
                              key={m.id}
                              label={m.meaning ? `${m.name} (${m.meaning})` : m.name}
                              active={has}
                              onPress={() => {
                                if (!has && activeModalDraft.mark_ids.length >= 3) return;
                                updateDraft(activeModalProduct, (d) => ({
                                  ...d,
                                  mark_ids: has ? d.mark_ids.filter((x) => x !== m.id) : [...d.mark_ids, m.id],
                                }));
                              }}
                            />
                          );
                        })}
                      </View>
                    </View>
                  )}

                  {cellModal.field === 'unit' && (
                    <View style={styles.chipRow}>
                      {UNITS.map((u) => (
                        <Chip
                          key={u}
                          label={u}
                          active={activeModalDraft.unit === u}
                          onPress={() => {
                            updateDraft(activeModalProduct, (d) => ({ ...d, unit: u }));
                            setCellModal(null);
                          }}
                        />
                      ))}
                    </View>
                  )}

                  {cellModal.field === 'size' && (
                    <View style={{ gap: 8 }}>
                      <Text style={styles.muted}>Up to 5 size boxes (blank boxes at the end are omitted):</Text>
                      {[0, 1, 2, 3, 4].map((idx) => (
                        <TextInput
                          key={idx}
                          style={styles.input}
                          placeholder={`Size ${idx + 1}`}
                          placeholderTextColor={colors.muted}
                          value={activeModalDraft.size[idx] ?? ''}
                          onChangeText={(val) =>
                            updateDraft(activeModalProduct, (d) => {
                              const next = [...d.size];
                              while (next.length <= idx) next.push('');
                              next[idx] = val;
                              return { ...d, size: next };
                            })
                          }
                        />
                      ))}
                    </View>
                  )}
                </ScrollView>

                <View style={[styles.row, { justifyContent: 'flex-end' }]}>
                  <Button title="Done" onPress={() => setCellModal(null)} />
                </View>
              </>
            )}
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}
