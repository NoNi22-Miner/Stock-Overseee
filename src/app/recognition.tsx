import { router, useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { Alert, FlatList, Platform, Pressable, ScrollView, Switch, TextInput, useWindowDimensions, View } from 'react-native';
import { DefaultGradePicker } from '../components/DefaultGradePicker';
import { KeyboardView } from '../components/KeyboardView';
import { Button, Card, Chip, Field, styles, Text } from '../components/ui';
import {
  deleteCategory,
  deleteSpelling,
  deleteTerm,
  listProducts,
  saveCategory,
  saveDocTypes,
  saveRecognitionConfig,
  saveSpelling,
  saveTerm,
  setDefaultGrade,
} from '../lib/api';
import { useAuth, useRole } from '../lib/auth';
import { cached } from '../lib/offline';
import { notifyRecognitionChanged, useRecognition } from '../lib/recognition';
import { cleanText, patternText, UNITS } from '../lib/recognize';
import { can, isDesktopWeb } from '../lib/roles';
import { colors, fs } from '../lib/theme';
import type { Category, Product, RecognitionConfig, RecognitionMatchMode, SizeBox, Term, TermKind } from '../lib/types';

type Tab = 'category' | TermKind | 'spelling';
const TABS: { key: Tab; label: string; one: string; hint: string }[] = [
  { key: 'category', label: 'Categories', one: 'category', hint: 'e.g. PLAT BESI, BESI BETON ULIR' },
  { key: 'grade', label: 'Grades', one: 'grade', hint: 'e.g. A, B, C' },
  { key: 'label', label: 'Labels', one: 'label', hint: 'Standard / spec, e.g. SS400, U-280, SCH40' },
  { key: 'brand', label: 'Brands', one: 'brand', hint: 'e.g. KP, AS-T, VM' },
  { key: 'mark', label: 'Marks', one: 'mark', hint: 'e.g. * (other quality), NS (non standard)' },
  { key: 'spelling', label: 'Spellings', one: 'spelling alias', hint: 'e.g. PLT 15X4X8 KP -> item' },
];

const MATCH_MODES: { key: RecognitionMatchMode; label: string; desc: string }[] = [
  {
    key: 'size_label',
    label: 'Size + Label (Fast)',
    desc: 'Fast & light: searches Size + Brand / Label / Mark first. When two types share Size & Labels (e.g. PLAT BESI SS400 vs PLAT BESI), lets the user choose the type.',
  },
  {
    key: 'balanced',
    label: 'Balanced',
    desc: 'Weighs Category strongly when scanned, and still finds matching Size + Labels when Category is omitted.',
  },
  {
    key: 'full',
    label: 'Full Name (Strict)',
    desc: 'Checks Category, Grade, Labels, Size, Brand and Marks with equal strictness.',
  },
];

const splitList = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim().replace(/\s+/g, ' '))
    .filter(Boolean);

type Draft = {
  id: string | null;
  name: string;
  aliases: string;
  meaning: string;
  unit: string;
  pattern: SizeBox[];
  targetGradeId: string | null;
};

type SpellingDraft = {
  originalSpelling: string | null;
  spelling: string;
  productId: string | null;
  productFilter: string;
};

const emptyDraft = (unit = 'Pcs'): Draft => ({
  id: null,
  name: '',
  aliases: '',
  meaning: '',
  unit,
  pattern: [],
  targetGradeId: null,
});

/** Team Leader / Oversee: the lists & scanner rules items use. Everyone else can look. */
export default function RecognitionScreen() {
  const role = useRole();
  const { profile } = useAuth();
  const manage = can.manageProducts(role);
  const { width } = useWindowDimensions();
  const showDesktopEditor = isDesktopWeb(Platform.OS, width) && can.webEditor(role, profile?.can_web_editor);
  const isWide = Platform.OS === 'web' || width >= 860;
  const { data, config, docTypes, reload, error } = useRecognition();
  const [products, setProducts] = useState<Product[]>([]);
  const [tab, setTab] = useState<Tab>('category');
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [spellingDraft, setSpellingDraft] = useState<SpellingDraft | null>(null);
  const [busy, setBusy] = useState(false);

  const [showRules, setShowRules] = useState(true);
  const [ruleDraft, setRuleDraft] = useState<RecognitionConfig | null>(null);
  const [ignoreText, setIgnoreText] = useState<string | null>(null);
  const [rulesBusy, setRulesBusy] = useState(false);
  const [docTypesText, setDocTypesText] = useState<string | null>(null);
  const [docBusy, setDocBusy] = useState(false);
  const [liveStatus, setLiveStatus] = useState<string | null>(null);

  const activeRule = ruleDraft ?? config;
  const activeIgnoreText = ignoreText ?? config.ignore_words.join(', ');
  const activeDocTypesText = docTypesText ?? docTypes.join(', ');
  const parsedDocTypes = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const part of activeDocTypesText.split(',')) {
      const code = part.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 12);
      if (!code || seen.has(code)) continue;
      seen.add(code);
      out.push(code);
    }
    return out.slice(0, 12);
  }, [activeDocTypesText]);

  useFocusEffect(
    useCallback(() => {
      reload();
      cached('products', listProducts)
        .then((r) => setProducts(r.value))
        .catch(() => {});
    }, [reload]),
  );

  const counts = useMemo(() => {
    const n = new Map<string, number>();
    const add = (id: string | null | undefined) => id && n.set(id, (n.get(id) ?? 0) + 1);
    for (const p of products) {
      add(p.category_id);
      add(p.grade_id);
      add(p.brand_id);
      (p.label_ids ?? []).forEach(add);
      (p.mark_ids ?? []).forEach(add);
    }
    return n;
  }, [products]);

  const info = TABS.find((t) => t.key === tab)!;
  const q = search.trim().toUpperCase();
  const entries: (Category | Term)[] =
    tab === 'spelling'
      ? []
      : (tab === 'category' ? data.categories : data.terms.filter((t) => t.kind === tab))
          .filter((e) => !q || e.name.toUpperCase().includes(q) || (e.aliases ?? []).some((a) => a.toUpperCase().includes(q)))
          .sort((a, b) => a.name.localeCompare(b.name));

  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const spellingRows = data.spellings
    .map(([spelling, productId]) => ({
      spelling,
      productId,
      product: productById.get(productId) ?? null,
    }))
    .filter((row) => {
      if (!q) return true;
      return (
        row.spelling.toUpperCase().includes(q) ||
        (row.product?.name.toUpperCase().includes(q) ?? false) ||
        (row.product?.barcode.toUpperCase().includes(q) ?? false)
      );
    })
    .sort((a, b) => a.spelling.localeCompare(b.spelling));

  const pickerProducts = useMemo(() => {
    if (!spellingDraft) return [];
    const words = spellingDraft.productFilter.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return products
      .filter(
        (p) =>
          p.is_active &&
          words.every((w) => p.name.toLowerCase().includes(w) || p.barcode.toLowerCase().includes(w)),
      )
      .slice(0, 15);
  }, [products, spellingDraft]);

  function edit(e: Category | Term) {
    if (!manage || tab === 'spelling') return;
    const c = tab === 'category' ? (e as Category) : null;
    setSpellingDraft(null);
    setDraft({
      id: e.id,
      name: e.name,
      aliases: (e.aliases ?? []).join(', '),
      meaning: c ? '' : ((e as Term).meaning ?? ''),
      unit: c?.default_unit ?? 'Pcs',
      pattern: c ? (c.size_pattern ?? []).map((b) => ({ ...b })) : [],
      targetGradeId: (c ? c.target_grade_id : (e as Term).target_grade_id) ?? null,
    });
  }

  async function pickDefault(gradeId: string) {
    try {
      await setDefaultGrade(gradeId);
      await reload();
      notifyRecognitionChanged();
      setLiveStatus('Updated standard grade across all open screens.');
    } catch (e) {
      Alert.alert('Could not save the standard grade', (e as Error).message);
    }
  }

  async function save() {
    if (!draft || tab === 'spelling') return;
    setBusy(true);
    try {
      if (tab === 'category') {
        await saveCategory(draft.id, {
          name: draft.name,
          aliases: splitList(draft.aliases),
          default_unit: draft.unit,
          target_grade_id: draft.targetGradeId,
          size_pattern: draft.pattern
            .map((b) => ({
              name: b.name.trim(),
              ...(b.unit?.trim() ? { unit: b.unit.trim() } : {}),
              ...(b.optional ? { optional: true } : {}),
              ...(b.default?.trim() ? { default: b.default.trim() } : {}),
            }))
            .filter((b) => b.name),
        });
      } else {
        await saveTerm(draft.id, {
          kind: tab,
          name: draft.name,
          aliases: splitList(draft.aliases),
          meaning: draft.meaning.trim() || null,
          target_grade_id: tab === 'grade' ? null : draft.targetGradeId,
        });
      }
      const savedName = draft.name;
      setDraft(null);
      await reload();
      notifyRecognitionChanged();
      setLiveStatus(`Live recognition updated: saved "${savedName}".`);
    } catch (e) {
      Alert.alert('Could not save', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function removeById(id: string, name: string) {
    if (tab === 'spelling') return;
    Alert.alert(`Delete ${name}?`, 'It can only be deleted when no item uses it.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          try {
            await (tab === 'category' ? deleteCategory(id) : deleteTerm(id));
            if (draft?.id === id) setDraft(null);
            await reload();
            notifyRecognitionChanged();
            setLiveStatus(`Removed "${name}" from recognition table.`);
          } catch (e) {
            Alert.alert('Could not delete', (e as Error).message);
          }
        },
      },
    ]);
  }

  function remove() {
    if (!draft?.id) return;
    removeById(draft.id, draft.name);
  }

  async function saveSpellingEntry() {
    if (!spellingDraft) return;
    const text = cleanText(spellingDraft.spelling);
    if (!text) {
      Alert.alert('Spelling required', 'Enter the paper / OCR spelling text.');
      return;
    }
    if (!spellingDraft.productId) {
      Alert.alert('Pick target item', 'Choose the catalog product this spelling maps to.');
      return;
    }
    setBusy(true);
    try {
      if (spellingDraft.originalSpelling && cleanText(spellingDraft.originalSpelling) !== text) {
        await deleteSpelling(spellingDraft.originalSpelling);
      }
      await saveSpelling(text, spellingDraft.productId);
      setSpellingDraft(null);
      await reload();
      notifyRecognitionChanged();
      setLiveStatus(`Saved spelling "${text}" live across scanners & data grid.`);
    } catch (e) {
      Alert.alert('Could not save spelling', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function confirmDeleteSpelling(spelling: string) {
    Alert.alert(`Delete spelling "${spelling}"?`, 'Paper lines matching this phrase will fall back to normal rules.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          try {
            await deleteSpelling(spelling);
            if (spellingDraft?.originalSpelling === spelling) setSpellingDraft(null);
            await reload();
            notifyRecognitionChanged();
            setLiveStatus(`Deleted spelling "${spelling}".`);
          } catch (e) {
            Alert.alert('Could not delete spelling', (e as Error).message);
          }
        },
      },
    ]);
  }

  const setBox = (i: number, patch: Partial<SizeBox>) =>
    setDraft((d) => d && { ...d, pattern: d.pattern.map((b, j) => (j === i ? { ...b, ...patch } : b)) });

  const editor = draft && (
    <Card style={{ gap: 10, borderColor: colors.primary }}>
      <Text style={styles.title}>{draft.id ? `Edit ${info.one}` : `New ${info.one}`}</Text>
      <Field
        label="Name"
        value={draft.name}
        onChangeText={(name) => setDraft({ ...draft, name })}
        autoCapitalize="characters"
        placeholder={info.hint}
        maxLength={tab === 'category' ? 60 : 40}
      />
      <Field
        label="Other spellings on paper (comma between)"
        value={draft.aliases}
        onChangeText={(aliases) => setDraft({ ...draft, aliases })}
        autoCapitalize="characters"
        placeholder={tab === 'category' ? 'e.g. BB ULIR, BESI ULIR' : 'e.g. U280, U 280'}
      />
      {tab !== 'category' && (
        <Field
          label="Meaning (optional)"
          value={draft.meaning}
          onChangeText={(meaning) => setDraft({ ...draft, meaning })}
          maxLength={120}
        />
      )}
      {tab !== 'grade' && <GradeAssign grades={data.terms.filter((t) => t.kind === 'grade')} draft={draft} setDraft={setDraft} />}
      {tab === 'category' && (
        <>
          <Text style={styles.label}>Default unit</Text>
          <View style={styles.chipRow}>
            {UNITS.map((u) => (
              <Chip key={u} label={u} active={draft.unit === u} onPress={() => setDraft({ ...draft, unit: u })} />
            ))}
          </View>
          <Text style={styles.label}>Size pattern (up to 5 boxes, in the order written on paper)</Text>
          {draft.pattern.map((b, i) => (
            <View key={i} style={{ gap: 6, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 8 }}>
              <View style={styles.row}>
                <Text style={[styles.muted, { width: 18 }]}>{i + 1}.</Text>
                <TextInput
                  style={[styles.input, { flex: 1, minWidth: 0 }]}
                  value={b.name}
                  onChangeText={(name) => setBox(i, { name })}
                  placeholder="Box name, e.g. Tebal"
                  placeholderTextColor={colors.muted}
                />
                <TextInput
                  style={[styles.input, { width: 64 }]}
                  value={b.unit ?? ''}
                  onChangeText={(unit) => setBox(i, { unit })}
                  placeholder="unit"
                  placeholderTextColor={colors.muted}
                  autoCapitalize="none"
                />
                <Pressable
                  hitSlop={8}
                  onPress={() => setDraft({ ...draft, pattern: draft.pattern.filter((_, j) => j !== i) })}
                >
                  <Text style={{ color: colors.out, fontWeight: '800', fontSize: fs(18) }}>✕</Text>
                </Pressable>
              </View>
              <View style={styles.row}>
                <TextInput
                  style={[styles.input, { flex: 1, minWidth: 0 }]}
                  value={b.default ?? ''}
                  onChangeText={(v) => setBox(i, { default: v })}
                  placeholder="If left out, use… (e.g. 6m)"
                  placeholderTextColor={colors.muted}
                  autoCapitalize="none"
                />
                <Text style={styles.muted}>Optional</Text>
                <Switch value={!!b.optional} onValueChange={(optional) => setBox(i, { optional })} />
              </View>
            </View>
          ))}
          {draft.pattern.length < 5 && (
            <Button
              title="+ Add size box"
              variant="outline"
              onPress={() => setDraft({ ...draft, pattern: [...draft.pattern, { name: '' }] })}
            />
          )}
          <Text style={styles.muted}>
            {
              'A unit (mm, m, " or \') is added when only a number is typed. "If left out" fills the last box when an item size does not have it, e.g. Panjang 6m.'
            }
          </Text>
        </>
      )}
      <View style={styles.row}>
        <Button title="Save" style={{ flex: 1 }} onPress={save} loading={busy} disabled={!draft.name.trim()} />
        <Button
          title="Cancel"
          variant="outline"
          color={colors.muted}
          style={{ flex: 1 }}
          onPress={() => setDraft(null)}
        />
      </View>
      {draft.id && <Button title="Delete" variant="outline" color={colors.out} onPress={remove} />}
    </Card>
  );

  const spellingEditor = tab === 'spelling' && spellingDraft && (
    <Card style={{ gap: 10, borderColor: colors.primary }}>
      <Text style={styles.title}>
        {spellingDraft.originalSpelling ? `Edit Spelling: ${spellingDraft.originalSpelling}` : 'New Custom Spelling Alias'}
      </Text>
      <Field
        label="Paper / OCR spelling phrase"
        value={spellingDraft.spelling}
        onChangeText={(spelling) => setSpellingDraft({ ...spellingDraft, spelling })}
        autoCapitalize="characters"
        placeholder="e.g. PLT 15X4X8 KP NS"
      />
      <Field
        label="Filter target catalog item"
        value={spellingDraft.productFilter}
        onChangeText={(productFilter) => setSpellingDraft({ ...spellingDraft, productFilter })}
        placeholder="Type barcode or item keywords..."
      />
      {spellingDraft.productId && (
        <View style={{ backgroundColor: colors.primarySoft, borderRadius: 8, padding: 8 }}>
          <Text style={{ color: colors.primary, fontWeight: '700' }}>
            Target: {productById.get(spellingDraft.productId)?.name ?? spellingDraft.productId}
          </Text>
        </View>
      )}
      <View style={{ maxHeight: 200, borderWidth: 1, borderColor: colors.border, borderRadius: 8 }}>
        <ScrollView nestedScrollEnabled style={{ padding: 6 }}>
          {pickerProducts.map((p) => {
            const active = spellingDraft.productId === p.id;
            return (
              <Pressable
                key={p.id}
                onPress={() => setSpellingDraft({ ...spellingDraft, productId: p.id })}
                style={{
                  paddingVertical: 8,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  backgroundColor: active ? colors.primarySoft : 'transparent',
                }}
              >
                <Text style={{ color: active ? colors.primary : colors.text, fontWeight: '700' }}>{p.name}</Text>
                <Text style={styles.muted}>
                  {p.barcode} · {p.unit}
                </Text>
              </Pressable>
            );
          })}
          {!pickerProducts.length && <Text style={styles.muted}>No active items match that filter.</Text>}
        </ScrollView>
      </View>
      <View style={styles.row}>
        <Button
          title="Save Spelling"
          style={{ flex: 1 }}
          onPress={saveSpellingEntry}
          loading={busy}
          disabled={!spellingDraft.spelling.trim() || !spellingDraft.productId}
        />
        <Button
          title="Cancel"
          variant="outline"
          color={colors.muted}
          style={{ flex: 1 }}
          onPress={() => setSpellingDraft(null)}
        />
      </View>
      {spellingDraft.originalSpelling && (
        <Button
          title="Delete Spelling"
          variant="outline"
          color={colors.out}
          onPress={() => confirmDeleteSpelling(spellingDraft.originalSpelling!)}
        />
      )}
    </Card>
  );

  async function saveRules() {
    setRulesBusy(true);
    try {
      const next: RecognitionConfig = {
        ...activeRule,
        ignore_words: [
          ...new Set(
            activeIgnoreText
              .split(',')
              .map((w) => cleanText(w))
              .filter(Boolean),
          ),
        ].slice(0, 40),
      };
      await saveRecognitionConfig(next);
      setRuleDraft(null);
      setIgnoreText(null);
      await reload();
      notifyRecognitionChanged();
      setLiveStatus('Scanner & recognition rules updated live across open screens.');
      Alert.alert('Saved', 'Scanner & recognition rules updated for the whole team.');
    } catch (e) {
      Alert.alert('Could not save rules', (e as Error).message);
    } finally {
      setRulesBusy(false);
    }
  }

  async function saveDocTypesList() {
    if (!parsedDocTypes.length) {
      Alert.alert('Add at least one document type', 'Example: DO, TGO, OTC');
      return;
    }
    setDocBusy(true);
    try {
      await saveDocTypes(parsedDocTypes);
      setDocTypesText(null);
      await reload();
      notifyRecognitionChanged();
      setLiveStatus(`Document types updated live: ${parsedDocTypes.join(', ')}`);
      Alert.alert('Saved', `Document types updated: ${parsedDocTypes.join(', ')}`);
    } catch (e) {
      Alert.alert('Could not save document types', (e as Error).message);
    } finally {
      setDocBusy(false);
    }
  }

  type ListRow =
    | { kind: 'entry'; entry: Category | Term }
    | { kind: 'spelling'; spelling: string; productId: string; product: Product | null };

  const visibleListData: ListRow[] =
    !isWide && (draft || spellingDraft)
      ? []
      : tab === 'spelling'
        ? spellingRows.map((s) => ({ kind: 'spelling' as const, ...s }))
        : entries.map((entry) => ({ kind: 'entry' as const, entry }));

  return (
    <KeyboardView style={styles.screen}>
    <FlatList
      style={{ flex: 1 }}
      contentContainerStyle={[styles.pad, { paddingBottom: 40 }]}
      keyboardShouldPersistTaps="handled"
      data={visibleListData}
      keyExtractor={(row) => (row.kind === 'spelling' ? `sp:${row.spelling}` : `en:${row.entry.id}`)}
      ListHeaderComponent={
        <View style={{ gap: 12 }}>
          {showDesktopEditor && (
            <Card style={{ borderColor: colors.primary, gap: 8 }}>
              <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }]}>
                <View style={{ flex: 1, minWidth: 260 }}>
                  <Text style={styles.title}>Desktop Bulk Editor Available</Text>
                  <Text style={styles.muted}>
                    Edit Categories, Terms, noisy OCR Aliases, and Product Weights in full-width spreadsheet tables.
                  </Text>
                </View>
                <Button title="Open Desktop Bulk Editor →" onPress={() => router.push('/web-editor')} />
              </View>
            </Card>
          )}
          <Card style={{ gap: 10 }}>
            <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
              <View style={{ flex: 1 }}>
                <Text style={styles.title}>Document Types (DO / TGO / OTC)</Text>
                <Text style={styles.muted}>Shown on Scan & History so staff tag every movement to its paperwork.</Text>
              </View>
            </View>
            <View style={styles.chipRow}>
              {parsedDocTypes.map((dt) => (
                <Chip key={dt} label={dt} active color={colors.primary} onPress={() => {}} />
              ))}
            </View>
            <Field
              label="Document initials (comma separated)"
              value={activeDocTypesText}
              onChangeText={(t) => manage && setDocTypesText(t.toUpperCase())}
              editable={manage}
              autoCapitalize="characters"
              placeholder="DO, TGO, OTC"
            />
            {manage && docTypesText !== null && (
              <View style={styles.row}>
                <Button
                  title="Save doc types"
                  style={{ flex: 1 }}
                  loading={docBusy}
                  onPress={saveDocTypesList}
                />
                <Button
                  title="Reset"
                  variant="outline"
                  color={colors.muted}
                  onPress={() => setDocTypesText(null)}
                />
              </View>
            )}
          </Card>

          <Card style={{ gap: 10 }}>
            <Pressable
              onPress={() => setShowRules((v) => !v)}
              style={[styles.row, { justifyContent: 'space-between' }]}
            >
              <View style={{ flex: 1 }}>
                <Text style={styles.title}>Scanner & Recognition Rules</Text>
                <Text style={styles.muted}>
                  {MATCH_MODES.find((m) => m.key === activeRule.match_mode)?.label ?? activeRule.match_mode}
                  {activeRule.fast_ocr ? ' · Fast OCR' : ' · Full OCR'}
                </Text>
              </View>
              <Text style={{ color: colors.primary, fontWeight: '700' }}>{showRules ? 'Hide' : 'Edit'}</Text>
            </Pressable>

            {showRules && (
              <View style={{ gap: 10, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 10 }}>
                <Text style={styles.label}>Matching rule</Text>
                <View style={styles.chipRow}>
                  {MATCH_MODES.map((m) => (
                    <Chip
                      key={m.key}
                      label={m.label}
                      active={activeRule.match_mode === m.key}
                      onPress={() => manage && setRuleDraft({ ...activeRule, match_mode: m.key })}
                    />
                  ))}
                </View>
                <Text style={styles.muted}>
                  {MATCH_MODES.find((m) => m.key === activeRule.match_mode)?.desc}
                </Text>

                <View style={[styles.row, { justifyContent: 'space-between' }]}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: colors.text, fontWeight: '600' }}>Fast & Light Camera OCR</Text>
                    <Text style={styles.muted}>Compresses & downsizes cropped box before OCR for faster reads.</Text>
                  </View>
                  <Switch
                    value={activeRule.fast_ocr}
                    disabled={!manage}
                    onValueChange={(fast_ocr) => setRuleDraft({ ...activeRule, fast_ocr })}
                  />
                </View>

                <View style={[styles.row, { justifyContent: 'space-between' }]}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: colors.text, fontWeight: '600' }}>Auto-pick only if 1 clear match</Text>
                    <Text style={styles.muted}>
                      When 2+ types share the same Size & Labels (e.g. SS400 vs plain), always show the list to pick.
                    </Text>
                  </View>
                  <Switch
                    value={activeRule.auto_pick_single}
                    disabled={!manage}
                    onValueChange={(auto_pick_single) => setRuleDraft({ ...activeRule, auto_pick_single })}
                  />
                </View>

                <Field
                  label="Ignored words (comma between, optional)"
                  value={activeIgnoreText}
                  onChangeText={(t) => manage && setIgnoreText(t)}
                  editable={manage}
                  autoCapitalize="characters"
                  placeholder="e.g. PCS, QTY, UKURAN, HARAP CEK"
                />

                {manage && (ruleDraft !== null || ignoreText !== null) && (
                  <View style={styles.row}>
                    <Button
                      title="Save scanner rules"
                      style={{ flex: 1 }}
                      loading={rulesBusy}
                      onPress={saveRules}
                    />
                    <Button
                      title="Reset"
                      variant="outline"
                      color={colors.muted}
                      onPress={() => {
                        setRuleDraft(null);
                        setIgnoreText(null);
                      }}
                    />
                  </View>
                )}
              </View>
            )}
          </Card>

          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            {TABS.map((t) => {
              const tabCount =
                t.key === 'category'
                  ? data.categories.length
                  : t.key === 'spelling'
                    ? data.spellings.length
                    : data.terms.filter((x) => x.kind === t.key).length;
              return (
                <Chip
                  key={t.key}
                  label={`${t.label} ${tabCount}`}
                  active={tab === t.key}
                  onPress={() => {
                    setTab(t.key);
                    setDraft(null);
                    setSpellingDraft(null);
                    setSearch('');
                  }}
                />
              );
            })}
          </ScrollView>
          <Text style={styles.muted}>
            {tab === 'spelling'
              ? 'Custom paper or OCR spellings map straight to an exact catalog item. Add, edit, or delete mappings live without touching product records.'
              : 'Items are named from these lists: Category Grade · Labels · Size · Brand Mark. Other spellings help the camera and the Excel import recognise paperwork. A category, label, brand or mark can assign a grade.'}
          </Text>
          {tab === 'grade' && (
            <Card>
              <DefaultGradePicker
                terms={data.terms}
                configuredId={data.defaultGradeId}
                onPick={pickDefault}
                disabled={!manage}
              />
            </Card>
          )}
          {liveStatus && (
            <Card style={{ borderColor: colors.in, padding: 10 }}>
              <Text style={{ color: colors.in, fontWeight: '700' }}>{liveStatus}</Text>
            </Card>
          )}
          {error && <Text style={{ color: colors.out }}>{error}</Text>}
          {editor}
          {spellingEditor}
          {(isWide || (!draft && !spellingDraft)) && (
            <View style={styles.row}>
              <TextInput
                style={[styles.input, { flex: 1 }]}
                placeholder={`Search ${info.label.toLowerCase()}`}
                placeholderTextColor={colors.muted}
                value={search}
                onChangeText={setSearch}
                autoCapitalize="characters"
              />
              {manage && (
                <Button
                  title="+ Add"
                  onPress={() => {
                    if (tab === 'spelling') {
                      setDraft(null);
                      setSpellingDraft({
                        originalSpelling: null,
                        spelling: search.trim(),
                        productId: null,
                        productFilter: '',
                      });
                    } else {
                      setSpellingDraft(null);
                      setDraft(emptyDraft());
                    }
                  }}
                />
              )}
            </View>
          )}
        </View>
      }
      ListEmptyComponent={
        !isWide && (draft || spellingDraft) ? undefined : <Text style={styles.empty}>Nothing here yet.</Text>
      }
      renderItem={({ item: row }) => {
        if (row.kind === 'spelling') {
          return (
            <Card style={{ gap: 6 }}>
              <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={styles.title}>{row.spelling}</Text>
                  <Text style={{ color: colors.text }}>
                    → {row.product ? `${row.product.name} (${row.product.barcode})` : `Product ID: ${row.productId}`}
                  </Text>
                </View>
                {manage && (
                  <View style={[styles.row, { gap: 6 }]}>
                    <Chip
                      label="Edit"
                      active={spellingDraft?.originalSpelling === row.spelling}
                      onPress={() =>
                        setSpellingDraft({
                          originalSpelling: row.spelling,
                          spelling: row.spelling,
                          productId: row.productId,
                          productFilter: row.product?.name ?? '',
                        })
                      }
                    />
                    <Chip
                      label="Del"
                      active={false}
                      color={colors.out}
                      onPress={() => confirmDeleteSpelling(row.spelling)}
                    />
                  </View>
                )}
              </View>
            </Card>
          );
        }

        const item = row.entry;
        const c = tab === 'category' ? (item as Category) : null;
        const t = c ? null : (item as Term);
        const n = counts.get(item.id) ?? 0;
        return (
          <Pressable
            onPress={() => edit(item)}
            style={({ pressed }) => [styles.card, pressed && manage && { opacity: 0.7 }]}
          >
            <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
              <Text style={[styles.title, { flex: 1 }]}>{item.name}</Text>
              <Text style={styles.muted}>
                {n} item{n === 1 ? '' : 's'}
              </Text>
              {manage && (
                <View style={[styles.row, { gap: 6 }]}>
                  <Chip label="Edit" active={draft?.id === item.id} onPress={() => edit(item)} />
                  <Chip label="Del" active={false} color={colors.out} onPress={() => removeById(item.id, item.name)} />
                </View>
              )}
            </View>
            {!!item.aliases?.length && <Text style={styles.muted}>Also: {item.aliases.join(', ')}</Text>}
            {item.target_grade_id && (
              <Text style={styles.muted}>
                Assigns grade {data.terms.find((g) => g.id === item.target_grade_id)?.name ?? '?'}
              </Text>
            )}
            {t?.meaning && <Text style={{ color: colors.text }}>{t.meaning}</Text>}
            {c && (
              <Text style={{ color: colors.text }}>
                {patternText(c.size_pattern ?? [])} · {c.default_unit}
              </Text>
            )}
          </Pressable>
        );
      }}
    />
    </KeyboardView>
  );
}

/** Grade this entry assigns when an item name matches it and does not name a grade itself. */
function GradeAssign({
  grades,
  draft,
  setDraft,
}: {
  grades: Term[];
  draft: Draft;
  setDraft: (d: Draft) => void;
}) {
  const sorted = [...grades].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return (
    <View style={{ gap: 6 }}>
      <Text style={styles.label}>Assign grade</Text>
      <View style={styles.chipRow}>
        <Chip
          label="Standard grade"
          active={!draft.targetGradeId}
          color={colors.muted}
          onPress={() => setDraft({ ...draft, targetGradeId: null })}
        />
        {sorted.map((g) => (
          <Chip
            key={g.id}
            label={g.name}
            active={draft.targetGradeId === g.id}
            onPress={() => setDraft({ ...draft, targetGradeId: g.id })}
          />
        ))}
      </View>
      <Text style={styles.muted}>
        When an item name matches this entry and does not name a grade, the item uses this grade instead of the
        standard one. You can still change the grade on the item.
      </Text>
    </View>
  );
}
