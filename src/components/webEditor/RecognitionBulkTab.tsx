import { useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, Switch, TextInput, View } from 'react-native';
import { Button, Card, Chip, styles, Text } from '../ui';
import { DEFAULT_RECOGNITION_CONFIG, normalizeRecognitionConfig, patternText, UNITS } from '../../lib/recognize';
import type { RecognitionData } from '../../lib/recognition';
import { colors, fs } from '../../lib/theme';
import type {
  BulkAliasInput,
  BulkCategoryInput,
  BulkTermInput,
  BulkUpsertRecognitionPayload,
  Product,
  RecognitionConfig,
  RecognitionMatchMode,
  SizeBox,
  TermKind,
} from '../../lib/types';
import { findNoisyAliases } from '../../lib/webEditor';
import type { ReviewChangeRow } from './ReviewChangesModal';

export type EditableCategoryRow = {
  key: string;
  id: string | null;
  name: string;
  aliasesText: string;
  default_unit: string;
  target_grade_id: string | null;
  size_pattern: SizeBox[];
  isNew?: boolean;
};

export type EditableTermRow = {
  key: string;
  id: string | null;
  kind: TermKind;
  name: string;
  aliasesText: string;
  meaning: string;
  target_grade_id: string | null;
  isNew?: boolean;
};

export type EditableAliasRow = {
  key: string;
  original_spelling: string | null;
  spelling: string;
  product_id: string;
  isNew?: boolean;
};

export type RecognitionDraftState = {
  categories: Map<string, EditableCategoryRow>;
  deletedCategoryIds: Set<string>;
  terms: Map<string, EditableTermRow>;
  deletedTermIds: Set<string>;
  aliases: Map<string, EditableAliasRow>;
  deletedSpellings: Set<string>;
  config: RecognitionConfig | null;
  docTypesText: string | null;
};

export function emptyRecognitionDraftState(): RecognitionDraftState {
  return {
    categories: new Map(),
    deletedCategoryIds: new Set(),
    terms: new Map(),
    deletedTermIds: new Set(),
    aliases: new Map(),
    deletedSpellings: new Set(),
    config: null,
    docTypesText: null,
  };
}

const splitComma = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim().replace(/\s+/g, ' '))
    .filter(Boolean);

export function buildRecognitionDiffAndPayload(
  draft: RecognitionDraftState,
  data: RecognitionData,
  liveConfig: RecognitionConfig,
  liveDocTypes: string[],
  products: Product[],
): {
  reviewRows: ReviewChangeRow[];
  payload: BulkUpsertRecognitionPayload;
  errors: string[];
} {
  const catOrig = new Map(data.categories.map((c) => [c.id, c]));
  const termOrig = new Map(data.terms.map((t) => [t.id, t]));
  const prodById = new Map(products.map((p) => [p.id, p]));
  const reviewRows: ReviewChangeRow[] = [];
  const errors: string[] = [];

  const categoriesOut: BulkCategoryInput[] = [];
  for (const row of draft.categories.values()) {
    if (row.id && draft.deletedCategoryIds.has(row.id)) continue;
    const name = row.name.trim().replace(/\s+/g, ' ');
    if (!name) {
      errors.push('Category name cannot be blank.');
      continue;
    }
    const aliases = splitComma(row.aliasesText);
    const pattern = row.size_pattern
      .map((b) => ({
        name: b.name.trim(),
        ...(b.unit?.trim() ? { unit: b.unit.trim() } : {}),
        ...(b.optional ? { optional: true } : {}),
        ...(b.default?.trim() ? { default: b.default.trim() } : {}),
      }))
      .filter((b) => b.name);

    const orig = row.id ? catOrig.get(row.id) : undefined;
    if (
      orig &&
      orig.name === name &&
      orig.default_unit === row.default_unit &&
      (orig.target_grade_id ?? null) === row.target_grade_id &&
      (orig.aliases ?? []).join(',') === aliases.join(',') &&
      JSON.stringify(orig.size_pattern ?? []) === JSON.stringify(pattern)
    ) {
      continue;
    }

    categoriesOut.push({
      id: row.id,
      name,
      aliases,
      size_pattern: pattern,
      default_unit: row.default_unit,
      target_grade_id: row.target_grade_id,
    });
    reviewRows.push({
      key: `cat:${row.key}`,
      name: `Category: ${name}`,
      badges: [orig ? 'Update' : 'New'],
      before: orig ? `${orig.name} (${orig.default_unit}) · Aliases: ${(orig.aliases ?? []).join(', ') || '—'}` : 'New',
      after: `${name} (${row.default_unit}) · Aliases: ${aliases.join(', ') || '—'}`,
    });
  }

  const deleteCatIds = [...draft.deletedCategoryIds];
  for (const id of deleteCatIds) {
    const orig = catOrig.get(id);
    if (!orig) continue;
    reviewRows.push({
      key: `delcat:${id}`,
      name: `Category: ${orig.name}`,
      badges: ['Delete'],
      before: orig.name,
      after: '(Deleted)',
    });
  }

  const termsOut: BulkTermInput[] = [];
  for (const row of draft.terms.values()) {
    if (row.id && draft.deletedTermIds.has(row.id)) continue;
    const name = row.name.trim().replace(/\s+/g, ' ');
    if (!name) {
      errors.push(`${row.kind.toUpperCase()} name cannot be blank.`);
      continue;
    }
    const aliases = splitComma(row.aliasesText);
    const meaning = row.meaning.trim() || null;
    const orig = row.id ? termOrig.get(row.id) : undefined;
    if (
      orig &&
      orig.kind === row.kind &&
      orig.name === name &&
      (orig.meaning ?? null) === meaning &&
      (orig.target_grade_id ?? null) === (row.kind === 'grade' ? null : row.target_grade_id) &&
      (orig.aliases ?? []).join(',') === aliases.join(',')
    ) {
      continue;
    }
    termsOut.push({
      id: row.id,
      kind: row.kind,
      name,
      aliases,
      meaning,
      target_grade_id: row.kind === 'grade' ? null : row.target_grade_id,
    });
    reviewRows.push({
      key: `term:${row.key}`,
      name: `${row.kind.toUpperCase()}: ${name}`,
      badges: [orig ? 'Update' : 'New'],
      before: orig ? `${orig.name} · Aliases: ${(orig.aliases ?? []).join(', ') || '—'}` : 'New',
      after: `${name} · Aliases: ${aliases.join(', ') || '—'}${meaning ? ` · ${meaning}` : ''}`,
    });
  }

  const deleteTermIds = [...draft.deletedTermIds];
  for (const id of deleteTermIds) {
    const orig = termOrig.get(id);
    if (!orig) continue;
    reviewRows.push({
      key: `delterm:${id}`,
      name: `${orig.kind.toUpperCase()}: ${orig.name}`,
      badges: ['Delete'],
      before: orig.name,
      after: '(Deleted)',
    });
  }

  const aliasOrig = new Map(data.spellings);
  const aliasesOut: BulkAliasInput[] = [];
  for (const row of draft.aliases.values()) {
    if (row.original_spelling && draft.deletedSpellings.has(row.original_spelling)) continue;
    const cleaned = row.spelling.trim().replace(/\s+/g, ' ').toUpperCase();
    if (cleaned.length < 2 || cleaned.length > 95 || /[\r\n]/.test(cleaned)) {
      errors.push(`OCR Spelling "${row.spelling}" must be 2–95 single-line characters.`);
      continue;
    }
    const origProdId = row.original_spelling ? aliasOrig.get(row.original_spelling) : undefined;
    if (row.original_spelling === cleaned && origProdId === row.product_id) continue;
    if (!row.product_id) {
      errors.push(`Select a target item for OCR spelling "${cleaned}".`);
      continue;
    }
    aliasesOut.push({
      original_spelling: row.original_spelling,
      spelling: cleaned,
      product_id: row.product_id,
    });
    const nextProd = prodById.get(row.product_id);
    const prevProd = origProdId ? prodById.get(origProdId) : undefined;
    reviewRows.push({
      key: `alias:${row.key}`,
      name: `OCR Alias: ${cleaned}`,
      badges: [row.original_spelling ? 'Update' : 'New'],
      before: row.original_spelling ? `${row.original_spelling} -> ${prevProd?.name ?? '—'}` : 'New',
      after: `${cleaned} -> ${nextProd?.name ?? row.product_id}`,
    });
  }

  const deleteSpellings = [...draft.deletedSpellings];
  for (const sp of deleteSpellings) {
    const pid = aliasOrig.get(sp);
    reviewRows.push({
      key: `delalias:${sp}`,
      name: `OCR Alias: ${sp}`,
      badges: ['Delete'],
      before: `${sp} -> ${pid ? (prodById.get(pid)?.name ?? 'Item') : 'Item'}`,
      after: '(Deleted)',
    });
  }

  let nextConfig: RecognitionConfig | undefined;
  if (draft.config) {
    const norm = normalizeRecognitionConfig(draft.config);
    if (norm.ignore_words.length > 40) {
      errors.push('Ignored words limit is 40 words.');
    } else if (JSON.stringify(norm) !== JSON.stringify(normalizeRecognitionConfig(liveConfig))) {
      nextConfig = norm;
      reviewRows.push({
        key: 'cfg:rules',
        name: 'Scanner & Recognition Rules',
        badges: ['Rules'],
        before: `${liveConfig.match_mode} · Fast:${liveConfig.fast_ocr ? 'Y' : 'N'} · Auto:${liveConfig.auto_pick_single ? 'Y' : 'N'}`,
        after: `${norm.match_mode} · Fast:${norm.fast_ocr ? 'Y' : 'N'} · Auto:${norm.auto_pick_single ? 'Y' : 'N'} · Ignore(${norm.ignore_words.length})`,
      });
    }
  }

  let nextDocTypes: string[] | undefined;
  if (draft.docTypesText != null) {
    const parsedDocs = [
      ...new Set(
        draft.docTypesText
          .split(',')
          .map((d) => d.trim().toUpperCase())
          .filter(Boolean),
      ),
    ];
    if (parsedDocs.length === 0) {
      errors.push('Add at least 1 document type (e.g. DO, TGO, OTC).');
    } else if (parsedDocs.length > 12) {
      errors.push('Maximum 12 document types allowed.');
    } else if (parsedDocs.join(',') !== liveDocTypes.join(',')) {
      nextDocTypes = parsedDocs;
      reviewRows.push({
        key: 'cfg:doctypes',
        name: 'Document Types',
        badges: ['Doc Types'],
        before: liveDocTypes.join(', '),
        after: parsedDocs.join(', '),
      });
    }
  }

  const payload: BulkUpsertRecognitionPayload = {
    ...(categoriesOut.length ? { categories: categoriesOut } : {}),
    ...(deleteCatIds.length ? { delete_category_ids: deleteCatIds } : {}),
    ...(termsOut.length ? { terms: termsOut } : {}),
    ...(deleteTermIds.length ? { delete_term_ids: deleteTermIds } : {}),
    ...(aliasesOut.length ? { aliases: aliasesOut } : {}),
    ...(deleteSpellings.length ? { delete_spellings: deleteSpellings } : {}),
    ...(nextConfig ? { config: nextConfig } : {}),
    ...(nextDocTypes ? { doc_types: nextDocTypes } : {}),
  };

  return { reviewRows, payload, errors };
}

type SubTab = 'categories' | 'terms' | 'aliases' | 'rules';

const MATCH_MODE_OPTIONS: { key: RecognitionMatchMode; label: string; desc: string }[] = [
  { key: 'size_label', label: 'Size + Label (Fast)', desc: 'Indexes Size + Brand / Label / Mark first for quick matching.' },
  { key: 'balanced', label: 'Balanced', desc: 'Weighs Category when read, while still matching Size + Label combos.' },
  { key: 'full', label: 'Full Name (Strict)', desc: 'Scores Category, Grade, Labels, Size, Brand, and Marks equally.' },
];

export function RecognitionBulkTab({
  data,
  config,
  docTypes,
  products,
  draft,
  setDraft,
  onBanner,
}: {
  data: RecognitionData;
  config: RecognitionConfig;
  docTypes: string[];
  products: Product[];
  draft: RecognitionDraftState;
  setDraft: (next: RecognitionDraftState) => void;
  onBanner: (b: { ok: boolean; text: string } | null) => void;
}) {
  const [subTab, setSubTab] = useState<SubTab>('categories');
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<TermKind | 'all'>('all');
  const [selectedAliasKeys, setSelectedAliasKeys] = useState<Set<string>>(new Set());

  const [patternModalCatKey, setPatternModalCatKey] = useState<string | null>(null);
  const [productPickerAliasKey, setProductPickerAliasKey] = useState<string | null>(null);
  const [productPickerQuery, setProductPickerQuery] = useState('');

  const grades = useMemo(
    () => data.terms.filter((t) => t.kind === 'grade').sort((a, b) => a.name.localeCompare(b.name)),
    [data.terms],
  );
  const gradeById = useMemo(() => new Map(grades.map((g) => [g.id, g])), [grades]);
  const prodById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const usageCounts = useMemo(() => {
    const map = new Map<string, number>();
    const bump = (id: string | null) => id && map.set(id, (map.get(id) ?? 0) + 1);
    for (const p of products) {
      bump(p.category_id);
      bump(p.grade_id);
      bump(p.brand_id);
      (p.label_ids ?? []).forEach(bump);
      (p.mark_ids ?? []).forEach(bump);
    }
    return map;
  }, [products]);

  const q = search.trim().toLowerCase();

  // Merge DB categories with draft edits + added rows
  const categoryRows: EditableCategoryRow[] = useMemo(() => {
    const rows: EditableCategoryRow[] = data.categories
      .filter((c) => !draft.deletedCategoryIds.has(c.id))
      .map((c) => {
        const d = draft.categories.get(c.id);
        return (
          d ?? {
            key: c.id,
            id: c.id,
            name: c.name,
            aliasesText: (c.aliases ?? []).join(', '),
            default_unit: c.default_unit,
            target_grade_id: c.target_grade_id,
            size_pattern: (c.size_pattern ?? []).map((b) => ({ ...b })),
          }
        );
      });
    for (const d of draft.categories.values()) {
      if (d.isNew) rows.unshift(d);
    }
    return rows
      .filter((r) => !q || r.name.toLowerCase().includes(q) || r.aliasesText.toLowerCase().includes(q))
      .sort((a, b) => (a.isNew === b.isNew ? a.name.localeCompare(b.name) : a.isNew ? -1 : 1));
  }, [data.categories, draft.categories, draft.deletedCategoryIds, q]);

  const termRows: EditableTermRow[] = useMemo(() => {
    const rows: EditableTermRow[] = data.terms
      .filter((t) => !draft.deletedTermIds.has(t.id))
      .map((t) => {
        const d = draft.terms.get(t.id);
        return (
          d ?? {
            key: t.id,
            id: t.id,
            kind: t.kind,
            name: t.name,
            aliasesText: (t.aliases ?? []).join(', '),
            meaning: t.meaning ?? '',
            target_grade_id: t.target_grade_id,
          }
        );
      });
    for (const d of draft.terms.values()) {
      if (d.isNew) rows.unshift(d);
    }
    return rows
      .filter(
        (r) =>
          (kindFilter === 'all' || r.kind === kindFilter) &&
          (!q || r.name.toLowerCase().includes(q) || r.aliasesText.toLowerCase().includes(q) || r.meaning.toLowerCase().includes(q)),
      )
      .sort((a, b) => (a.isNew === b.isNew ? a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) : a.isNew ? -1 : 1));
  }, [data.terms, draft.terms, draft.deletedTermIds, kindFilter, q]);

  const aliasRows: EditableAliasRow[] = useMemo(() => {
    const rows: EditableAliasRow[] = data.spellings
      .filter(([sp]) => !draft.deletedSpellings.has(sp))
      .map(([spelling, product_id]) => {
        const d = draft.aliases.get(spelling);
        return (
          d ?? {
            key: spelling,
            original_spelling: spelling,
            spelling,
            product_id,
          }
        );
      });
    for (const d of draft.aliases.values()) {
      if (d.isNew) rows.unshift(d);
    }
    return rows
      .filter((r) => {
        if (!q) return true;
        const p = prodById.get(r.product_id);
        return (
          r.spelling.toLowerCase().includes(q) ||
          (p?.name.toLowerCase().includes(q) ?? false) ||
          (p?.barcode.toLowerCase().includes(q) ?? false)
        );
      })
      .sort((a, b) => (a.isNew === b.isNew ? a.spelling.localeCompare(b.spelling) : a.isNew ? -1 : 1));
  }, [data.spellings, draft.aliases, draft.deletedSpellings, prodById, q]);

  const noisyCandidates = useMemo(() => findNoisyAliases(data.spellings, products), [data.spellings, products]);

  function cloneDraft(): RecognitionDraftState {
    return {
      categories: new Map(draft.categories),
      deletedCategoryIds: new Set(draft.deletedCategoryIds),
      terms: new Map(draft.terms),
      deletedTermIds: new Set(draft.deletedTermIds),
      aliases: new Map(draft.aliases),
      deletedSpellings: new Set(draft.deletedSpellings),
      config: draft.config ? { ...draft.config, ignore_words: [...draft.config.ignore_words] } : null,
      docTypesText: draft.docTypesText,
    };
  }

  function updateCat(row: EditableCategoryRow, patch: Partial<EditableCategoryRow>) {
    const next = cloneDraft();
    next.categories.set(row.key, { ...row, ...patch });
    setDraft(next);
  }

  function addCategoryRow() {
    const key = `newcat-${Date.now()}`;
    const next = cloneDraft();
    next.categories.set(key, {
      key,
      id: null,
      name: '',
      aliasesText: '',
      default_unit: 'Pcs',
      target_grade_id: null,
      size_pattern: [],
      isNew: true,
    });
    setDraft(next);
  }

  function removeCategoryRow(row: EditableCategoryRow) {
    const next = cloneDraft();
    if (row.id) {
      const used = usageCounts.get(row.id) ?? 0;
      if (used > 0) {
        onBanner({ ok: false, text: `Cannot delete "${row.name}": ${used} product(s) still reference it.` });
        return;
      }
      next.deletedCategoryIds.add(row.id);
      next.categories.delete(row.key);
    } else {
      next.categories.delete(row.key);
    }
    setDraft(next);
  }

  function updateTerm(row: EditableTermRow, patch: Partial<EditableTermRow>) {
    const next = cloneDraft();
    next.terms.set(row.key, { ...row, ...patch });
    setDraft(next);
  }

  function addTermRow() {
    const key = `newterm-${Date.now()}`;
    const next = cloneDraft();
    next.terms.set(key, {
      key,
      id: null,
      kind: kindFilter === 'all' ? 'label' : kindFilter,
      name: '',
      aliasesText: '',
      meaning: '',
      target_grade_id: null,
      isNew: true,
    });
    setDraft(next);
  }

  function removeTermRow(row: EditableTermRow) {
    const next = cloneDraft();
    if (row.id) {
      const used = usageCounts.get(row.id) ?? 0;
      if (used > 0) {
        onBanner({ ok: false, text: `Cannot delete "${row.name}": ${used} product(s) still use this term.` });
        return;
      }
      next.deletedTermIds.add(row.id);
      next.terms.delete(row.key);
    } else {
      next.terms.delete(row.key);
    }
    setDraft(next);
  }

  function updateAlias(row: EditableAliasRow, patch: Partial<EditableAliasRow>) {
    const next = cloneDraft();
    next.aliases.set(row.key, { ...row, ...patch });
    setDraft(next);
  }

  function addAliasRow() {
    const firstActive = products.find((p) => p.is_active) ?? products[0];
    if (!firstActive) return;
    const key = `newalias-${Date.now()}`;
    const next = cloneDraft();
    next.aliases.set(key, {
      key,
      original_spelling: null,
      spelling: search.trim().toUpperCase(),
      product_id: firstActive.id,
      isNew: true,
    });
    setDraft(next);
  }

  function bulkDeleteSelectedAliases() {
    if (!selectedAliasKeys.size) return;
    const next = cloneDraft();
    for (const k of selectedAliasKeys) {
      const existing = draft.aliases.get(k);
      if (existing?.isNew) {
        next.aliases.delete(k);
      } else {
        const spell = existing?.original_spelling ?? k;
        next.deletedSpellings.add(spell);
        next.aliases.delete(k);
      }
    }
    setDraft(next);
    setSelectedAliasKeys(new Set());
    onBanner({ ok: true, text: `Staged deletion of ${selectedAliasKeys.size} OCR alias(es).` });
  }

  const activeConfig = draft.config ?? config ?? DEFAULT_RECOGNITION_CONFIG;
  const activeIgnoreText = activeConfig.ignore_words.join(', ');
  const activeDocText = draft.docTypesText ?? docTypes.join(', ');

  const patternCatRow = patternModalCatKey
    ? categoryRows.find((r) => r.key === patternModalCatKey) ?? null
    : null;
  const pickerAliasRow = productPickerAliasKey
    ? aliasRows.find((r) => r.key === productPickerAliasKey) ?? null
    : null;

  const pickerMatches = useMemo(() => {
    const ws = productPickerQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return products
      .filter((p) => !ws.length || ws.every((w) => p.name.toLowerCase().includes(w) || p.barcode.toLowerCase().includes(w)))
      .slice(0, 30);
  }, [products, productPickerQuery]);

  return (
    <View style={{ gap: 12 }}>
      <Card style={{ gap: 10 }}>
        <View style={[styles.row, { flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center' }]}>
          <View style={styles.chipRow}>
            <Chip
              label={`Categories (${categoryRows.length})`}
              active={subTab === 'categories'}
              onPress={() => setSubTab('categories')}
            />
            <Chip
              label={`Terms: Labels / Grades / Brands / Marks (${termRows.length})`}
              active={subTab === 'terms'}
              onPress={() => setSubTab('terms')}
            />
            <Chip
              label={`Learned OCR Aliases (${aliasRows.length})`}
              active={subTab === 'aliases'}
              onPress={() => setSubTab('aliases')}
            />
            <Chip
              label="Rules & Doc Types"
              active={subTab === 'rules'}
              onPress={() => setSubTab('rules')}
            />
          </View>

          {subTab !== 'rules' && (
            <View style={[styles.row, { minWidth: 320 }]}>
              <TextInput
                style={[styles.input, { minWidth: 220 }]}
                placeholder="Search recognition entries..."
                placeholderTextColor={colors.muted}
                value={search}
                onChangeText={setSearch}
              />
              {subTab === 'categories' && <Button title="+ Category" onPress={addCategoryRow} />}
              {subTab === 'terms' && <Button title="+ Term" onPress={addTermRow} />}
              {subTab === 'aliases' && <Button title="+ OCR Alias" onPress={addAliasRow} />}
            </View>
          )}
        </View>
      </Card>

      {subTab === 'categories' && (
        <Card style={{ padding: 10, gap: 6 }}>
          <Text style={styles.muted}>
            Renaming a Category automatically rebuilds structured product names inside the same database transaction.
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator>
            <View style={{ minWidth: 1120 }}>
              <View
                style={{
                  flexDirection: 'row',
                  paddingVertical: 8,
                  paddingHorizontal: 8,
                  backgroundColor: colors.bg,
                  gap: 8,
                }}
              >
                <Text style={[styles.label, { width: 210 }]}>Category Name</Text>
                <Text style={[styles.label, { width: 280 }]}>Aliases (comma separated)</Text>
                <Text style={[styles.label, { width: 105 }]}>Default Unit</Text>
                <Text style={[styles.label, { width: 260 }]}>Size Pattern</Text>
                <Text style={[styles.label, { width: 115 }]}>Assign Grade</Text>
                <Text style={[styles.label, { width: 110 }]}>Actions</Text>
              </View>

              {categoryRows.map((row) => {
                const used = row.id ? usageCounts.get(row.id) ?? 0 : 0;
                const dirty = draft.categories.has(row.key);
                return (
                  <View
                    key={row.key}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      paddingVertical: 7,
                      paddingHorizontal: 8,
                      borderBottomWidth: 1,
                      borderBottomColor: colors.border,
                      backgroundColor: dirty ? '#EFF6FF' : 'transparent',
                      gap: 8,
                    }}
                  >
                    <TextInput
                      style={[styles.input, { width: 210, paddingVertical: 5 }]}
                      value={row.name}
                      placeholder="CATEGORY NAME"
                      placeholderTextColor={colors.muted}
                      onChangeText={(name) => updateCat(row, { name: name.toUpperCase() })}
                    />
                    <TextInput
                      style={[styles.input, { width: 280, paddingVertical: 5 }]}
                      value={row.aliasesText}
                      placeholder="PLT, PLATE"
                      placeholderTextColor={colors.muted}
                      onChangeText={(aliasesText) => updateCat(row, { aliasesText })}
                    />
                    <Chip
                      label={row.default_unit}
                      active
                      onPress={() => {
                        const idx = UNITS.indexOf(row.default_unit as (typeof UNITS)[number]);
                        updateCat(row, { default_unit: UNITS[(idx + 1) % UNITS.length] });
                      }}
                    />
                    <Pressable
                      onPress={() => setPatternModalCatKey(row.key)}
                      style={{
                        width: 260,
                        paddingVertical: 6,
                        paddingHorizontal: 8,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: colors.border,
                        backgroundColor: colors.card,
                      }}
                    >
                      <Text style={{ fontSize: fs(12), color: colors.text }} numberOfLines={1}>
                        {patternText(row.size_pattern)}
                      </Text>
                    </Pressable>
                    <Chip
                      label={row.target_grade_id ? (gradeById.get(row.target_grade_id)?.name ?? 'Grade') : 'None'}
                      active={!!row.target_grade_id}
                      onPress={() => {
                        const ids: (string | null)[] = [null, ...grades.map((g) => g.id)];
                        updateCat(row, { target_grade_id: ids[(ids.indexOf(row.target_grade_id) + 1) % ids.length] });
                      }}
                    />
                    <View style={{ width: 110, flexDirection: 'row', gap: 6, alignItems: 'center' }}>
                      <Text style={styles.muted}>{used} SKU</Text>
                      <Chip label="Del" active={false} color={colors.out} onPress={() => removeCategoryRow(row)} />
                    </View>
                  </View>
                );
              })}
            </View>
          </ScrollView>
        </Card>
      )}

      {subTab === 'terms' && (
        <Card style={{ padding: 10, gap: 8 }}>
          <View style={styles.chipRow}>
            {(['all', 'grade', 'label', 'brand', 'mark'] as const).map((k) => (
              <Chip
                key={k}
                label={k === 'all' ? 'All Kinds' : k.toUpperCase()}
                active={kindFilter === k}
                onPress={() => setKindFilter(k)}
              />
            ))}
          </View>

          <ScrollView horizontal showsHorizontalScrollIndicator>
            <View style={{ minWidth: 1060 }}>
              <View
                style={{
                  flexDirection: 'row',
                  paddingVertical: 8,
                  paddingHorizontal: 8,
                  backgroundColor: colors.bg,
                  gap: 8,
                }}
              >
                <Text style={[styles.label, { width: 95 }]}>Kind</Text>
                <Text style={[styles.label, { width: 185 }]}>Term Name</Text>
                <Text style={[styles.label, { width: 255 }]}>Aliases (comma separated)</Text>
                <Text style={[styles.label, { width: 210 }]}>Meaning / Note</Text>
                <Text style={[styles.label, { width: 115 }]}>Assign Grade</Text>
                <Text style={[styles.label, { width: 115 }]}>Actions</Text>
              </View>

              {termRows.map((row) => {
                const used = row.id ? usageCounts.get(row.id) ?? 0 : 0;
                const dirty = draft.terms.has(row.key);
                return (
                  <View
                    key={row.key}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      paddingVertical: 7,
                      paddingHorizontal: 8,
                      borderBottomWidth: 1,
                      borderBottomColor: colors.border,
                      backgroundColor: dirty ? '#EFF6FF' : 'transparent',
                      gap: 8,
                    }}
                  >
                    <View style={{ width: 95 }}>
                      <Chip
                        label={row.kind.toUpperCase()}
                        active
                        onPress={() => {
                          if (!row.isNew) return;
                          const kinds: TermKind[] = ['grade', 'label', 'brand', 'mark'];
                          updateTerm(row, { kind: kinds[(kinds.indexOf(row.kind) + 1) % kinds.length] });
                        }}
                      />
                    </View>
                    <TextInput
                      style={[styles.input, { width: 185, paddingVertical: 5 }]}
                      value={row.name}
                      placeholder="NAME"
                      placeholderTextColor={colors.muted}
                      onChangeText={(name) => updateTerm(row, { name })}
                    />
                    <TextInput
                      style={[styles.input, { width: 255, paddingVertical: 5 }]}
                      value={row.aliasesText}
                      placeholder="Aliases..."
                      placeholderTextColor={colors.muted}
                      onChangeText={(aliasesText) => updateTerm(row, { aliasesText })}
                    />
                    <TextInput
                      style={[styles.input, { width: 210, paddingVertical: 5 }]}
                      value={row.meaning}
                      placeholder="Optional meaning"
                      placeholderTextColor={colors.muted}
                      onChangeText={(meaning) => updateTerm(row, { meaning })}
                    />
                    <View style={{ width: 115 }}>
                      {row.kind === 'grade' ? (
                        <Text style={styles.muted}>—</Text>
                      ) : (
                        <Chip
                          label={row.target_grade_id ? (gradeById.get(row.target_grade_id)?.name ?? 'Grade') : 'None'}
                          active={!!row.target_grade_id}
                          onPress={() => {
                            const ids: (string | null)[] = [null, ...grades.map((g) => g.id)];
                            updateTerm(row, {
                              target_grade_id: ids[(ids.indexOf(row.target_grade_id) + 1) % ids.length],
                            });
                          }}
                        />
                      )}
                    </View>
                    <View style={{ width: 115, flexDirection: 'row', gap: 6, alignItems: 'center' }}>
                      <Text style={styles.muted}>{used} SKU</Text>
                      <Chip label="Del" active={false} color={colors.out} onPress={() => removeTermRow(row)} />
                    </View>
                  </View>
                );
              })}
            </View>
          </ScrollView>
        </Card>
      )}

      {subTab === 'aliases' && (
        <Card style={{ padding: 10, gap: 10 }}>
          <View style={[styles.row, { justifyContent: 'space-between', flexWrap: 'wrap', alignItems: 'center' }]}>
            <Text style={styles.muted}>
              Single-line phrases (2–95 chars). Reassign or bulk delete noisy camera/paper OCR phrases.
            </Text>
            <View style={styles.chipRow}>
              {noisyCandidates.length > 0 && (
                <Chip
                  label={`Select Noisy OCR (${noisyCandidates.length})`}
                  active={false}
                  color={colors.warn}
                  onPress={() => setSelectedAliasKeys(new Set(noisyCandidates.map((n) => n.spelling)))}
                />
              )}
              {selectedAliasKeys.size > 0 && (
                <Chip
                  label={`Delete Selected (${selectedAliasKeys.size})`}
                  active
                  color={colors.out}
                  onPress={bulkDeleteSelectedAliases}
                />
              )}
            </View>
          </View>

          <View style={{ gap: 4 }}>
            {aliasRows.map((row) => {
              const p = prodById.get(row.product_id);
              const dirty = draft.aliases.has(row.key);
              const checked = selectedAliasKeys.has(row.key);
              return (
                <View
                  key={row.key}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 10,
                    paddingVertical: 7,
                    paddingHorizontal: 8,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.border,
                    backgroundColor: dirty ? '#EFF6FF' : 'transparent',
                  }}
                >
                  <Pressable
                    onPress={() => {
                      const s = new Set(selectedAliasKeys);
                      if (s.has(row.key)) s.delete(row.key);
                      else s.add(row.key);
                      setSelectedAliasKeys(s);
                    }}
                    style={{
                      width: 28,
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
                    style={[styles.input, { flex: 1, paddingVertical: 5 }]}
                    value={row.spelling}
                    placeholder="OCR PHRASE (2-95 CHARS)"
                    placeholderTextColor={colors.muted}
                    maxLength={95}
                    onChangeText={(spelling) => updateAlias(row, { spelling: spelling.toUpperCase() })}
                  />
                  <Pressable
                    onPress={() => {
                      setProductPickerQuery('');
                      setProductPickerAliasKey(row.key);
                    }}
                    style={{
                      flex: 1.3,
                      paddingVertical: 7,
                      paddingHorizontal: 10,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.card,
                    }}
                  >
                    <Text style={{ color: p ? colors.text : colors.out, fontWeight: '600' }} numberOfLines={1}>
                      {p ? `${p.name} (${p.barcode})` : 'Pick Target Item...'}
                    </Text>
                  </Pressable>
                  <Chip
                    label="Del"
                    active={false}
                    color={colors.out}
                    onPress={() => {
                      const next = cloneDraft();
                      if (row.isNew) next.aliases.delete(row.key);
                      else {
                        next.deletedSpellings.add(row.original_spelling ?? row.key);
                        next.aliases.delete(row.key);
                      }
                      setDraft(next);
                    }}
                  />
                </View>
              );
            })}
          </View>
        </Card>
      )}

      {subTab === 'rules' && (
        <Card style={{ gap: 14 }}>
          <View style={{ gap: 6 }}>
            <Text style={styles.title}>Scanner Match Strategy</Text>
            <View style={styles.chipRow}>
              {MATCH_MODE_OPTIONS.map((m) => (
                <Chip
                  key={m.key}
                  label={m.label}
                  active={activeConfig.match_mode === m.key}
                  onPress={() => {
                    const next = cloneDraft();
                    next.config = { ...activeConfig, match_mode: m.key };
                    setDraft(next);
                  }}
                />
              ))}
            </View>
            <Text style={styles.muted}>
              {MATCH_MODE_OPTIONS.find((m) => m.key === activeConfig.match_mode)?.desc}
            </Text>
          </View>

          <View style={[styles.row, { justifyContent: 'space-between' }]}>
            <View style={{ flex: 1 }}>
              <Text style={{ fontWeight: '700', color: colors.text }}>Fast & Light Camera OCR</Text>
              <Text style={styles.muted}>Downscales cropped area before OCR for quicker camera reads.</Text>
            </View>
            <Switch
              value={activeConfig.fast_ocr}
              onValueChange={(fast_ocr) => {
                const next = cloneDraft();
                next.config = { ...activeConfig, fast_ocr };
                setDraft(next);
              }}
            />
          </View>

          <View style={[styles.row, { justifyContent: 'space-between' }]}>
            <View style={{ flex: 1 }}>
              <Text style={{ fontWeight: '700', color: colors.text }}>Auto-pick only when 1 clear match</Text>
              <Text style={styles.muted}>Shows choices whenever Size & Labels match multiple types.</Text>
            </View>
            <Switch
              value={activeConfig.auto_pick_single}
              onValueChange={(auto_pick_single) => {
                const next = cloneDraft();
                next.config = { ...activeConfig, auto_pick_single };
                setDraft(next);
              }}
            />
          </View>

          <View style={{ gap: 4 }}>
            <Text style={styles.label}>Ignored Words (comma separated, max 40)</Text>
            <TextInput
              style={styles.input}
              value={activeIgnoreText}
              onChangeText={(txt) => {
                const next = cloneDraft();
                next.config = {
                  ...activeConfig,
                  ignore_words: txt
                    .split(',')
                    .map((w) => w.trim().toUpperCase())
                    .filter(Boolean)
                    .slice(0, 40),
                };
                setDraft(next);
              }}
              placeholder="e.g. PCS, QTY, UKURAN"
              placeholderTextColor={colors.muted}
            />
          </View>

          <View style={{ gap: 4 }}>
            <Text style={styles.label}>Document Types (comma separated, max 12 — e.g. DO, TGO, OTC)</Text>
            <TextInput
              style={styles.input}
              value={activeDocText}
              onChangeText={(txt) => {
                const next = cloneDraft();
                next.docTypesText = txt.toUpperCase();
                setDraft(next);
              }}
              placeholder="DO, TGO, OTC"
              placeholderTextColor={colors.muted}
            />
          </View>
        </Card>
      )}

      {/* Category Size Pattern Modal */}
      <Modal
        visible={!!patternCatRow}
        transparent
        animationType="fade"
        onRequestClose={() => setPatternModalCatKey(null)}
      >
        <Pressable
          onPress={() => setPatternModalCatKey(null)}
          style={{ flex: 1, backgroundColor: 'rgba(15,23,42,0.5)', justifyContent: 'center', alignItems: 'center', padding: 20 }}
        >
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={{ width: '100%', maxWidth: 580, backgroundColor: colors.card, borderRadius: 14, padding: 18, gap: 12 }}
          >
            {patternCatRow && (
              <>
                <Text style={styles.title}>Size Pattern — {patternCatRow.name || 'New Category'}</Text>
                {[0, 1, 2, 3, 4].map((idx) => {
                  const box = patternCatRow.size_pattern[idx] ?? { name: '', unit: '', optional: false, default: '' };
                  return (
                    <View key={idx} style={[styles.row, { gap: 8, alignItems: 'center' }]}>
                      <TextInput
                        style={[styles.input, { flex: 1.3 }]}
                        placeholder={`Box ${idx + 1} name (e.g. Tebal)`}
                        placeholderTextColor={colors.muted}
                        value={box.name}
                        onChangeText={(val) => {
                          const nextPat = [...patternCatRow.size_pattern];
                          while (nextPat.length <= idx) nextPat.push({ name: '' });
                          nextPat[idx] = { ...box, name: val };
                          updateCat(patternCatRow, { size_pattern: nextPat });
                        }}
                      />
                      <TextInput
                        style={[styles.input, { width: 70 }]}
                        placeholder="Unit"
                        placeholderTextColor={colors.muted}
                        value={box.unit ?? ''}
                        onChangeText={(val) => {
                          const nextPat = [...patternCatRow.size_pattern];
                          while (nextPat.length <= idx) nextPat.push({ name: '' });
                          nextPat[idx] = { ...box, unit: val };
                          updateCat(patternCatRow, { size_pattern: nextPat });
                        }}
                      />
                      <TextInput
                        style={[styles.input, { width: 85 }]}
                        placeholder="Default"
                        placeholderTextColor={colors.muted}
                        value={box.default ?? ''}
                        onChangeText={(val) => {
                          const nextPat = [...patternCatRow.size_pattern];
                          while (nextPat.length <= idx) nextPat.push({ name: '' });
                          nextPat[idx] = { ...box, default: val };
                          updateCat(patternCatRow, { size_pattern: nextPat });
                        }}
                      />
                      <Chip
                        label={box.optional ? 'Opt' : 'Req'}
                        active={!!box.optional}
                        onPress={() => {
                          const nextPat = [...patternCatRow.size_pattern];
                          while (nextPat.length <= idx) nextPat.push({ name: '' });
                          nextPat[idx] = { ...box, optional: !box.optional };
                          updateCat(patternCatRow, { size_pattern: nextPat });
                        }}
                      />
                    </View>
                  );
                })}
                <View style={[styles.row, { justifyContent: 'flex-end' }]}>
                  <Button title="Done" onPress={() => setPatternModalCatKey(null)} />
                </View>
              </>
            )}
          </Pressable>
        </Pressable>
      </Modal>

      {/* Product Picker for OCR Alias Reassignment */}
      <Modal
        visible={!!pickerAliasRow}
        transparent
        animationType="fade"
        onRequestClose={() => setProductPickerAliasKey(null)}
      >
        <Pressable
          onPress={() => setProductPickerAliasKey(null)}
          style={{ flex: 1, backgroundColor: 'rgba(15,23,42,0.5)', justifyContent: 'center', alignItems: 'center', padding: 20 }}
        >
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={{ width: '100%', maxWidth: 560, maxHeight: '80%', backgroundColor: colors.card, borderRadius: 14, padding: 18, gap: 10 }}
          >
            {pickerAliasRow && (
              <>
                <Text style={styles.title}>Map &quot;{pickerAliasRow.spelling}&quot; to Item</Text>
                <TextInput
                  style={styles.input}
                  placeholder="Search item name or code..."
                  placeholderTextColor={colors.muted}
                  value={productPickerQuery}
                  onChangeText={setProductPickerQuery}
                />
                <ScrollView style={{ maxHeight: 340 }} contentContainerStyle={{ gap: 6 }}>
                  {pickerMatches.map((p) => (
                    <Pressable
                      key={p.id}
                      onPress={() => {
                        updateAlias(pickerAliasRow, { product_id: p.id });
                        setProductPickerAliasKey(null);
                      }}
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: pickerAliasRow.product_id === p.id ? colors.primary : colors.border,
                        backgroundColor: pickerAliasRow.product_id === p.id ? '#EFF6FF' : colors.bg,
                      }}
                    >
                      <Text style={{ fontWeight: '700', color: colors.text }}>{p.name}</Text>
                      <Text style={styles.muted}>
                        {p.barcode} · {p.unit}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
                <View style={[styles.row, { justifyContent: 'flex-end' }]}>
                  <Button title="Close" variant="outline" onPress={() => setProductPickerAliasKey(null)} />
                </View>
              </>
            )}
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}
