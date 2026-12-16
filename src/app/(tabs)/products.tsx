import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { FlatList, Pressable, RefreshControl, ScrollView, TextInput, View } from 'react-native';
import { KeyboardView } from '../../components/KeyboardView';
import { Button, Chip, Empty, styles, Text } from '../../components/ui';
import { formatQty, listCategories, listMyStock, listProducts } from '../../lib/api';
import { useRole } from '../../lib/auth';
import { can } from '../../lib/roles';
import { colors, fs } from '../../lib/theme';
import type { Category, Product } from '../../lib/types';

/** Category filter value: a category id, 'none' for uncategorized, or null for all. */
type CategoryFilter = string | 'none' | null;

export default function ProductsScreen() {
  const role = useRole();
  const manage = can.manageProducts(role);
  const [products, setProducts] = useState<Product[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [category, setCategory] = useState<CategoryFilter>(null);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Total qty across the locations this person can see. Null until that load succeeds. */
  const [qtyById, setQtyById] = useState<Map<string, number> | null>(null);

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

  const categoryName = (id: string | null) => categories.find((c) => c.id === id)?.name ?? 'Uncategorized';
  // Every word typed must be in the name or code, in any order ("plat 10mm kp").
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searching = words.length > 0;
  const matched = products.filter(
    (p) =>
      (category === null || (category === 'none' ? !p.category_id : p.category_id === category)) &&
      words.every((w) => p.name.toLowerCase().includes(w) || p.barcode.toLowerCase().includes(w)),
  );
  // No location filter here, so "in stock" is the total. Until totals load, show the full list.
  // Inactive rows are not in the stock view, so they stay in this catalog either way.
  const isZero = (p: Product) => qtyById != null && p.is_active && (qtyById.get(p.id) ?? 0) === 0;
  const hideZeros = qtyById != null && !searching;
  const shown = hideZeros ? matched.filter((p) => !isZero(p)) : matched;
  const hiddenZero = hideZeros ? matched.filter(isZero).length : 0;

  return (
    <KeyboardView style={styles.screen}>
      <View style={[styles.pad, { paddingBottom: 4 }]}>
        <View style={[styles.row, { flexWrap: 'wrap' }]}>
          {manage && (
            <Button
              title="+ Add item"
              style={{ flexGrow: 1 }}
              onPress={() => router.push({ pathname: '/product/[id]', params: { id: 'new' } })}
            />
          )}
          {manage && <Button title="Import" variant="outline" onPress={() => router.push('/import')} />}
          <Button title="Export CSO" variant="outline" onPress={() => router.push('/export')} />
          <Button title="Rules" variant="outline" onPress={() => router.push('/recognition')} />
        </View>
        <TextInput
          style={styles.input}
          placeholder="Search name or code"
          placeholderTextColor={colors.muted}
          value={search}
          onChangeText={setSearch}
        />
        {categories.length > 0 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            <Chip label="All" active={category === null} onPress={() => setCategory(null)} />
            {categories.map((c) => (
              <Chip key={c.id} label={c.name} active={category === c.id} onPress={() => setCategory(c.id)} />
            ))}
            <Chip label="Uncategorized" active={category === 'none'} onPress={() => setCategory('none')} />
          </ScrollView>
        )}
        {error && <Text style={{ color: colors.out }}>{error}</Text>}
      </View>
      <FlatList
        data={shown}
        keyExtractor={(p) => p.id}
        contentContainerStyle={{ padding: 16, paddingTop: 8, gap: 8 }}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
        ListEmptyComponent={
          loading ? undefined : (
            <Empty
              text={
                hiddenZero > 0
                  ? 'Nothing in stock. Search to find items at 0.'
                  : 'No items found.'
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
        renderItem={({ item }) => (
          <Pressable
            onPress={() => router.push(`/product/${item.id}`)}
            style={[styles.card, !item.is_active && { opacity: 0.5 }]}
          >
            <Text style={styles.title}>{item.name}</Text>
            <Text style={styles.muted}>
              {item.structured ? '' : `${categoryName(item.category_id)} · `}
              {item.barcode} · {item.unit} · min {formatQty(Number(item.min_stock))}
              {item.is_active ? '' : ' · inactive'}
            </Text>
            {isZero(item) && <Text style={{ color: colors.out, fontWeight: '700' }}>0 in stock</Text>}
            {!!item.grade_note && <Text style={styles.muted}>Remark: {item.grade_note}</Text>}
            {!item.structured && (
              <Text style={{ color: colors.warn, fontSize: fs(12), fontWeight: '700' }}>NOT STRUCTURED</Text>
            )}
          </Pressable>
        )}
      />
    </KeyboardView>
  );
}
