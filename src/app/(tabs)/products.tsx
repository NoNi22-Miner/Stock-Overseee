import { router, useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Switch,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { KeyboardView } from '../../components/KeyboardView';
import { Button, Card, Chip, Empty, styles, Text } from '../../components/ui';
import {
  deleteProduct,
  deleteProducts,
  formatQty,
  listCategories,
  listMyStock,
  listProducts,
  quickUpdateProduct,
} from '../../lib/api';
import { useAuth, useRole } from '../../lib/auth';
import { allowsDecimals, UNITS } from '../../lib/recognize';
import { can, isDesktopWeb } from '../../lib/roles';
import { colors, fs } from '../../lib/theme';
import type { Category, Product } from '../../lib/types';
import { formatWeightKg } from '../../lib/webEditor';

/** Category filter value: a category id, 'none' for uncategorized, or null for all. */
type CategoryFilter = string | 'none' | null;
type StatusFilter = 'all' | 'active' | 'archived';

type InlineDraft = {
  id: string;
  barcode: string;
  name: string;
  unit: string;
  minStock: string;
  weightKg: string;
  gradeNote: string;
  isActive: boolean;
  structured: boolean;
};

export default function ProductsScreen() {
  const role = useRole();
  const { profile } = useAuth();
  const { width } = useWindowDimensions();
  const manage = can.manageProducts(role);
  const showDesktopEditor = isDesktopWeb(Platform.OS, width) && can.webEditor(role, profile?.can_web_editor);
  const isWeb = Platform.OS === 'web';

  const [products, setProducts] = useState<Product[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [category, setCategory] = useState<CategoryFilter>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [hideZeroToggle, setHideZeroToggle] = useState(!isWeb);
  const [tableMode, setTableMode] = useState(isWeb);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null);

  /** Total qty across the locations this person can see. Null until that load succeeds. */
  const [qtyById, setQtyById] = useState<Map<string, number> | null>(null);

  // Inline quick editor & multi-select bulk actions
  const [draft, setDraft] = useState<InlineDraft | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [p, c, stock] = await Promise.all([
        listProducts(),
        listCategories(),
        listMyStock().catch(() => null),
      ]);
      setProducts(p);
      setCategories(c);
      if (!stock) {
        setQtyById(null);
      } else {
        const map = new Map<string, number>();
        for (const row of stock) map.set(row.product_id, (map.get(row.product_id) ?? 0) + row.qty);
        setQtyById(map);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const categoryName = useCallback(
    (id: string | null) => categories.find((c) => c.id === id)?.name ?? 'Uncategorized',
    [categories],
  );

  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searching = words.length > 0;

  const matched = useMemo(
    () =>
      products.filter((p) => {
        if (statusFilter === 'active' && !p.is_active) return false;
        if (statusFilter === 'archived' && p.is_active) return false;
        if (category !== null && (category === 'none' ? !!p.category_id : p.category_id !== category)) {
          return false;
        }
        return words.every((w) => p.name.toLowerCase().includes(w) || p.barcode.toLowerCase().includes(w));
      }),
    [category, products, statusFilter, words],
  );

  const isZero = useCallback(
    (p: Product) => qtyById != null && p.is_active && (qtyById.get(p.id) ?? 0) === 0,
    [qtyById],
  );
  const hideZeros = hideZeroToggle && qtyById != null && !searching && statusFilter !== 'archived';
  const shown = useMemo(() => (hideZeros ? matched.filter((p) => !isZero(p)) : matched), [hideZeros, isZero, matched]);
  const hiddenZero = hideZeros ? matched.filter(isZero).length : 0;

  const counts = useMemo(() => {
    let active = 0;
    let archived = 0;
    for (const p of products) {
      if (p.is_active) active += 1;
      else archived += 1;
    }
    return { all: products.length, active, archived };
  }, [products]);

  function startInlineEdit(item: Product) {
    if (!manage) return;
    setDraft({
      id: item.id,
      barcode: item.barcode,
      name: item.name,
      unit: item.unit,
      minStock: formatQty(Number(item.min_stock ?? 0)),
      weightKg: item.weight_kg != null ? formatWeightKg(item.weight_kg) : '',
      gradeNote: item.grade_note ?? '',
      isActive: item.is_active,
      structured: item.structured,
    });
  }

  async function saveInlineEdit() {
    if (!draft) return;
    const minNum = Number(draft.minStock.trim().replace(',', '.') || '0');
    if (Number.isNaN(minNum) || minNum < 0) {
      Alert.alert('Invalid Min Stock', 'Enter a non-negative number.');
      return;
    }
    if (!allowsDecimals(draft.unit) && !Number.isInteger(minNum)) {
      Alert.alert('Invalid Min Stock', `${draft.unit} requires whole numbers.`);
      return;
    }
    const rawWt = draft.weightKg.trim().replace(',', '.');
    const weightNum = rawWt ? Number(rawWt) : null;
    if (rawWt && (weightNum == null || !Number.isFinite(weightNum) || weightNum < 0)) {
      Alert.alert('Invalid Weight', 'Weight / Unit (KG) must be 0 or more.');
      return;
    }
    if (!draft.structured && !draft.name.trim()) {
      Alert.alert('Name required', 'Enter an item name.');
      return;
    }
    setSavingDraft(true);
    setBanner(null);
    try {
      const updated = await quickUpdateProduct(draft.id, {
        barcode: draft.barcode.trim(),
        ...(draft.structured ? {} : { name: draft.name.trim() }),
        unit: draft.unit,
        min_stock: minNum,
        weight_kg: weightNum,
        grade_note: draft.gradeNote.trim() || null,
        is_active: draft.isActive,
      });
      setProducts((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setDraft(null);
      setBanner({ ok: true, text: `Saved changes for "${updated.name}".` });
    } catch (e) {
      Alert.alert('Could not save item', (e as Error).message);
    } finally {
      setSavingDraft(false);
    }
  }

  function confirmDeleteSingle(item: Product) {
    if (!manage) return;
    Alert.alert(
      `Delete or Archive "${item.name}"?`,
      'Items with zero stock movements/transfers/shortages are permanently deleted. Items with ledger history are automatically archived (deactivated) so audit trails remain intact.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete / Archive',
          style: 'destructive',
          onPress: async () => {
            setBulkBusy(true);
            setBanner(null);
            try {
              const res = await deleteProduct(item.id);
              setSelectedIds((prev) => {
                const next = new Set(prev);
                next.delete(item.id);
                return next;
              });
              if (draft?.id === item.id) setDraft(null);
              await load();
              setBanner({
                ok: true,
                text: res.deleted
                  ? `Deleted "${res.name}" permanently.`
                  : `Archived "${res.name}" (deactivated because ledger history exists).`,
              });
            } catch (e) {
              Alert.alert('Could not delete item', (e as Error).message);
            } finally {
              setBulkBusy(false);
            }
          },
        },
      ],
    );
  }

  function toggleSelected(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectAllVisible() {
    setSelectedIds(new Set(shown.map((p) => p.id)));
  }

  function clearSelection() {
    setSelectedIds(new Set());
  }

  function confirmBulkDelete() {
    if (!manage || !selectedIds.size) return;
    const ids = [...selectedIds];
    Alert.alert(
      `Delete / Archive ${ids.length} selected item${ids.length === 1 ? '' : 's'}?`,
      'Items without ledger history will be permanently deleted. Items with ledger history will be archived (marked inactive).',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: `Process ${ids.length} Item${ids.length === 1 ? '' : 's'}`,
          style: 'destructive',
          onPress: async () => {
            setBulkBusy(true);
            setBanner(null);
            try {
              const res = await deleteProducts(ids);
              setSelectedIds(new Set());
              setDraft(null);
              await load();
              setBanner({
                ok: true,
                text: `Processed ${ids.length}: ${res.deleted_count} deleted, ${res.deactivated_count} archived (had history).`,
              });
            } catch (e) {
              Alert.alert('Bulk delete failed', (e as Error).message);
            } finally {
              setBulkBusy(false);
            }
          },
        },
      ],
    );
  }

  async function bulkSetActive(active: boolean) {
    if (!manage || !selectedIds.size) return;
    const ids = [...selectedIds];
    setBulkBusy(true);
    setBanner(null);
    try {
      let okCount = 0;
      for (const id of ids) {
        await quickUpdateProduct(id, { is_active: active });
        okCount += 1;
      }
      setSelectedIds(new Set());
      await load();
      setBanner({
        ok: true,
        text: `${active ? 'Activated' : 'Archived'} ${okCount} item${okCount === 1 ? '' : 's'}.`,
      });
    } catch (e) {
      Alert.alert('Bulk status update failed', (e as Error).message);
    } finally {
      setBulkBusy(false);
    }
  }

  const headerControls = (
    <View style={[styles.pad, { paddingBottom: 6, gap: 8 }]}>
      <View style={[styles.row, { flexWrap: 'wrap' }]}>
        {manage && (
          <Button
            title="+ Add item"
            style={{ flexGrow: 1 }}
            onPress={() => router.push({ pathname: '/product/[id]', params: { id: 'new' } })}
          />
        )}
        {showDesktopEditor && (
          <Button title="Desktop Editor" onPress={() => router.push('/web-editor')} />
        )}
        <Button title="Paper Batch" variant="outline" onPress={() => router.push('/paper-entry')} />
        {manage && <Button title="Import" variant="outline" onPress={() => router.push('/import')} />}
        <Button title="Export CSO" variant="outline" onPress={() => router.push('/export')} />
        <Button title="Customers" variant="outline" onPress={() => router.push('/customers')} />
        <Button title="Rules" variant="outline" onPress={() => router.push('/recognition')} />
      </View>

      <TextInput
        style={styles.input}
        placeholder="Search name or code (e.g. plat 10mm kp)"
        placeholderTextColor={colors.muted}
        value={search}
        onChangeText={setSearch}
      />

      <View style={[styles.row, { flexWrap: 'wrap', justifyContent: 'space-between' }]}>
        <View style={styles.chipRow}>
          <Chip label={`All (${counts.all})`} active={statusFilter === 'all'} onPress={() => setStatusFilter('all')} />
          <Chip
            label={`Active (${counts.active})`}
            active={statusFilter === 'active'}
            color={colors.in}
            onPress={() => setStatusFilter('active')}
          />
          <Chip
            label={`Archived (${counts.archived})`}
            active={statusFilter === 'archived'}
            color={colors.muted}
            onPress={() => setStatusFilter('archived')}
          />
          <Chip
            label={hideZeroToggle ? 'Hide 0 Stock ✓' : 'Show 0 Stock'}
            active={hideZeroToggle}
            onPress={() => setHideZeroToggle((v) => !v)}
          />
        </View>
        <View style={styles.chipRow}>
          <Chip
            label={tableMode ? 'Table Mode' : 'Card Mode'}
            active={tableMode}
            color={colors.primary}
            onPress={() => setTableMode((v) => !v)}
          />
        </View>
      </View>

      {categories.length > 0 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          <Chip label="All Categories" active={category === null} onPress={() => setCategory(null)} />
          {categories.map((c) => (
            <Chip key={c.id} label={c.name} active={category === c.id} onPress={() => setCategory(c.id)} />
          ))}
          <Chip label="Uncategorized" active={category === 'none'} onPress={() => setCategory('none')} />
        </ScrollView>
      )}

      {manage && (
        <View style={[styles.row, { flexWrap: 'wrap', justifyContent: 'space-between' }]}>
          <View style={styles.chipRow}>
            <Chip label={`Select Visible (${shown.length})`} active={false} onPress={selectAllVisible} />
            {selectedIds.size > 0 && <Chip label="Clear Selection" active={false} onPress={clearSelection} />}
          </View>
          {selectedIds.size > 0 && (
            <View style={styles.chipRow}>
              <Chip
                label={`Activate (${selectedIds.size})`}
                active
                color={colors.in}
                onPress={() => !bulkBusy && bulkSetActive(true)}
              />
              <Chip
                label={`Archive (${selectedIds.size})`}
                active
                color={colors.warn}
                onPress={() => !bulkBusy && bulkSetActive(false)}
              />
              <Chip
                label={`Delete / Archive (${selectedIds.size})`}
                active
                color={colors.out}
                onPress={() => !bulkBusy && confirmBulkDelete()}
              />
            </View>
          )}
        </View>
      )}

      {banner && (
        <Card style={{ borderColor: banner.ok ? colors.in : colors.out, padding: 10 }}>
          <Text style={{ color: banner.ok ? colors.in : colors.out, fontWeight: '700' }}>{banner.text}</Text>
        </Card>
      )}
      {error && <Text style={{ color: colors.out }}>{error}</Text>}
    </View>
  );

  const inlineEditorPanel = draft && (
    <Card style={{ gap: 10, borderColor: colors.primary, marginHorizontal: 16, marginBottom: 8 }}>
      <View style={[styles.row, { justifyContent: 'space-between' }]}>
        <Text style={styles.title}>Quick Master Data Edit</Text>
        <Button
          title="Open Full Editor →"
          variant="outline"
          onPress={() => {
            const id = draft.id;
            setDraft(null);
            router.push(`/product/${id}`);
          }}
        />
      </View>

      {!draft.structured ? (
        <View style={{ gap: 4 }}>
          <Text style={styles.label}>Item Name (Unstructured)</Text>
          <TextInput
            style={styles.input}
            value={draft.name}
            onChangeText={(name) => setDraft({ ...draft, name })}
          />
        </View>
      ) : (
        <View style={{ gap: 2 }}>
          <Text style={styles.label}>Structured Item Name</Text>
          <Text style={{ color: colors.text, fontWeight: '700' }}>{draft.name}</Text>
          <Text style={styles.muted}>To change Category, Size, Label or Grade parts, tap Open Full Editor.</Text>
        </View>
      )}

      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
        <View style={{ flex: 1, minWidth: 160, gap: 4 }}>
          <Text style={styles.label}>Barcode / SKU</Text>
          <TextInput
            style={styles.input}
            value={draft.barcode}
            onChangeText={(barcode) => setDraft({ ...draft, barcode })}
            autoCapitalize="none"
          />
        </View>
        <View style={{ flex: 0.8, minWidth: 110, gap: 4 }}>
          <Text style={styles.label}>Min Stock</Text>
          <TextInput
            style={styles.input}
            value={draft.minStock}
            onChangeText={(minStock) => setDraft({ ...draft, minStock })}
            keyboardType="decimal-pad"
          />
        </View>
        <View style={{ flex: 0.9, minWidth: 120, gap: 4 }}>
          <Text style={styles.label}>Weight / Unit (KG)</Text>
          <TextInput
            style={styles.input}
            value={draft.weightKg}
            onChangeText={(weightKg) => setDraft({ ...draft, weightKg })}
            placeholder={draft.unit === 'KG' ? '1' : 'Optional'}
            placeholderTextColor={colors.muted}
            keyboardType="decimal-pad"
          />
        </View>
        <View style={{ flex: 1.2, minWidth: 180, gap: 4 }}>
          <Text style={styles.label}>Remark / Grade Note</Text>
          <TextInput
            style={styles.input}
            value={draft.gradeNote}
            onChangeText={(gradeNote) => setDraft({ ...draft, gradeNote })}
            placeholder="Optional remark"
            placeholderTextColor={colors.muted}
          />
        </View>
      </View>

      <View style={{ gap: 4 }}>
        <Text style={styles.label}>Unit</Text>
        <View style={styles.chipRow}>
          {UNITS.map((u) => (
            <Chip key={u} label={u} active={draft.unit === u} onPress={() => setDraft({ ...draft, unit: u })} />
          ))}
        </View>
      </View>

      <View style={[styles.row, { justifyContent: 'space-between' }]}>
        <Text style={{ color: colors.text, fontWeight: '600' }}>Active in Catalog</Text>
        <Switch value={draft.isActive} onValueChange={(isActive) => setDraft({ ...draft, isActive })} />
      </View>

      <View style={styles.row}>
        <Button title="Save Changes" style={{ flex: 1 }} loading={savingDraft} onPress={saveInlineEdit} />
        <Button
          title="Cancel"
          variant="outline"
          color={colors.muted}
          style={{ flex: 1 }}
          onPress={() => setDraft(null)}
        />
      </View>
    </Card>
  );

  return (
    <KeyboardView style={styles.screen}>
      {headerControls}
      {inlineEditorPanel}

      {tableMode ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: 16, paddingTop: 4, paddingBottom: 48 }}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
        >
          <Text style={[styles.muted, { marginBottom: 8 }]}>
            {shown.length} item{shown.length === 1 ? '' : 's'}
            {hiddenZero > 0 ? ` · ${hiddenZero} with 0 stock hidden` : ''}
          </Text>

          {shown.length === 0 && !loading ? (
            <Empty
              text={hiddenZero > 0 ? 'Nothing in stock. Turn off Hide 0 Stock or search to view all.' : 'No items found.'}
            />
          ) : (
            <Card style={{ padding: 10 }}>
              <ScrollView horizontal showsHorizontalScrollIndicator>
                <View style={{ minWidth: 1020, gap: 4 }}>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      paddingVertical: 8,
                      paddingHorizontal: 8,
                      backgroundColor: colors.bg,
                      borderRadius: 8,
                      gap: 8,
                    }}
                  >
                    {manage && <Text style={[styles.label, { width: 34 }]}>Sel</Text>}
                    <Text style={[styles.label, { width: 270 }]}>Item Name</Text>
                    <Text style={[styles.label, { width: 135 }]}>Code / SKU</Text>
                    <Text style={[styles.label, { width: 80 }]}>Unit</Text>
                    <Text style={[styles.label, { width: 70, textAlign: 'right' }]}>Min</Text>
                    <Text style={[styles.label, { width: 80, textAlign: 'right' }]}>Stock</Text>
                    <Text style={[styles.label, { width: 95 }]}>Status</Text>
                    <Text style={[styles.label, { width: 195 }]}>Actions</Text>
                  </View>

                  {shown.map((item) => {
                    const checked = selectedIds.has(item.id);
                    const totalQty = qtyById?.get(item.id);
                    return (
                      <View
                        key={item.id}
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          paddingVertical: 9,
                          paddingHorizontal: 8,
                          borderBottomWidth: 1,
                          borderBottomColor: colors.border,
                          gap: 8,
                          opacity: item.is_active ? 1 : 0.6,
                        }}
                      >
                        {manage && (
                          <Pressable
                            onPress={() => toggleSelected(item.id)}
                            style={{
                              width: 34,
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
                        )}

                        <Pressable style={{ width: 270, gap: 2 }} onPress={() => router.push(`/product/${item.id}`)}>
                          <Text style={{ color: colors.text, fontWeight: '700' }}>{item.name}</Text>
                          {!item.structured && (
                            <Text style={{ color: colors.warn, fontSize: fs(11), fontWeight: '700' }}>
                              NOT STRUCTURED · {categoryName(item.category_id)}
                            </Text>
                          )}
                          {!!item.grade_note && <Text style={styles.muted}>Remark: {item.grade_note}</Text>}
                        </Pressable>

                        <Text style={{ width: 135, color: colors.muted }}>{item.barcode}</Text>
                        <Text style={{ width: 80, color: colors.text }}>{item.unit}</Text>
                        <Text style={{ width: 70, textAlign: 'right', color: colors.text }}>
                          {formatQty(Number(item.min_stock))}
                        </Text>
                        <Text
                          style={{
                            width: 80,
                            textAlign: 'right',
                            fontWeight: '700',
                            color: totalQty === 0 ? colors.out : colors.text,
                          }}
                        >
                          {totalQty == null ? '—' : formatQty(totalQty)}
                        </Text>
                        <Text
                          style={{
                            width: 95,
                            fontWeight: '700',
                            color: item.is_active ? colors.in : colors.muted,
                          }}
                        >
                          {item.is_active ? 'Active' : 'Archived'}
                        </Text>

                        <View style={{ width: 195, flexDirection: 'row', gap: 6 }}>
                          {manage ? (
                            <>
                              <Chip label="Quick Edit" active={draft?.id === item.id} onPress={() => startInlineEdit(item)} />
                              <Chip
                                label="Del"
                                active={false}
                                color={colors.out}
                                onPress={() => confirmDeleteSingle(item)}
                              />
                            </>
                          ) : (
                            <Chip label="View" active={false} onPress={() => router.push(`/product/${item.id}`)} />
                          )}
                        </View>
                      </View>
                    );
                  })}
                </View>
              </ScrollView>
            </Card>
          )}
        </ScrollView>
      ) : (
        <FlatList
          data={shown}
          keyExtractor={(p) => p.id}
          contentContainerStyle={{ padding: 16, paddingTop: 8, gap: 8, paddingBottom: 48 }}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
          ListEmptyComponent={
            loading ? undefined : (
              <Empty
                text={
                  hiddenZero > 0 ? 'Nothing in stock. Search or show 0 stock to find items.' : 'No items found.'
                }
              />
            )
          }
          ListHeaderComponent={
            <Text style={styles.muted}>
              {shown.length} item{shown.length === 1 ? '' : 's'}
              {hiddenZero > 0 ? ` · ${hiddenZero} with 0 stock hidden` : ''}
            </Text>
          }
          initialNumToRender={25}
          renderItem={({ item }) => {
            const checked = selectedIds.has(item.id);
            return (
              <Card style={{ opacity: item.is_active ? 1 : 0.6, gap: 6 }}>
                <View style={[styles.row, { alignItems: 'flex-start' }]}>
                  {manage && (
                    <Pressable
                      onPress={() => toggleSelected(item.id)}
                      style={{
                        width: 28,
                        height: 28,
                        marginTop: 2,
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
                  )}
                  <Pressable style={{ flex: 1 }} onPress={() => router.push(`/product/${item.id}`)}>
                    <Text style={styles.title}>{item.name}</Text>
                    <Text style={styles.muted}>
                      {item.structured ? '' : `${categoryName(item.category_id)} · `}
                      {item.barcode} · {item.unit} · min {formatQty(Number(item.min_stock))}
                      {item.weight_kg != null ? ` · ${formatWeightKg(item.weight_kg)} kg` : ''}
                      {item.is_active ? '' : ' · archived'}
                    </Text>
                    {isZero(item) && <Text style={{ color: colors.out, fontWeight: '700' }}>0 in stock</Text>}
                    {!!item.grade_note && <Text style={styles.muted}>Remark: {item.grade_note}</Text>}
                    {!item.structured && (
                      <Text style={{ color: colors.warn, fontSize: fs(12), fontWeight: '700' }}>NOT STRUCTURED</Text>
                    )}
                  </Pressable>
                </View>

                {manage && (
                  <View style={[styles.row, { justifyContent: 'flex-end' }]}>
                    <Chip label="Quick Edit" active={draft?.id === item.id} onPress={() => startInlineEdit(item)} />
                    <Chip label="Full Editor" active={false} onPress={() => router.push(`/product/${item.id}`)} />
                    <Chip label="Delete" active={false} color={colors.out} onPress={() => confirmDeleteSingle(item)} />
                  </View>
                )}
              </Card>
            );
          }}
        />
      )}
    </KeyboardView>
  );
}
