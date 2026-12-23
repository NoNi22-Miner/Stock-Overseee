import { useMemo, useState } from 'react';
import { ScrollView, TextInput, View } from 'react-native';
import { Card, Chip, styles, Text } from '../ui';
import type { ImportAdjustmentRow } from '../../lib/api';
import { allowsDecimals } from '../../lib/recognize';
import { colors, fs } from '../../lib/theme';
import type { Category, Location, Product, StockRow } from '../../lib/types';
import { formatPlainNum, formatWeightKg, totalWeightKg } from '../../lib/webEditor';
import type { ReviewChangeRow } from './ReviewChangesModal';

export function buildOpnameDiffAndRows(
  opnameDrafts: Map<string, string>,
  opnameNotes: Map<string, string>,
  defaultNote: string,
  products: Product[],
  locations: Location[],
  stockByLocProd: Map<string, StockRow>,
): {
  reviewRows: ReviewChangeRow[];
  adjustRows: ImportAdjustmentRow[];
  errors: string[];
} {
  const prodById = new Map(products.map((p) => [p.id, p]));
  const locById = new Map(locations.map((l) => [l.id, l]));
  const reviewRows: ReviewChangeRow[] = [];
  const adjustRows: ImportAdjustmentRow[] = [];
  const errors: string[] = [];

  for (const [key, rawCount] of opnameDrafts.entries()) {
    const trimmed = rawCount.trim().replace(',', '.');
    if (!trimmed) continue;
    const [locationId, productId] = key.split('|');
    const p = prodById.get(productId);
    const l = locById.get(locationId);
    if (!p || !l) continue;

    const nextQty = Number(trimmed);
    if (!Number.isFinite(nextQty) || nextQty < 0) {
      errors.push(`${l.code} · ${p.name}: count must be 0 or more.`);
      continue;
    }
    if (!allowsDecimals(p.unit) && !Number.isInteger(nextQty)) {
      errors.push(`${l.code} · ${p.name}: unit ${p.unit} requires whole numbers.`);
      continue;
    }

    const cur = stockByLocProd.get(key)?.qty ?? 0;
    if (nextQty === cur) continue;

    const delta = nextQty - cur;
    const note = (opnameNotes.get(key) ?? '').trim() || defaultNote.trim() || 'Stock Opname';

    adjustRows.push({
      product_id: p.id,
      location_id: l.id,
      qty: nextQty,
      note,
    });
    reviewRows.push({
      key,
      code: p.barcode,
      name: `${p.name} @ ${l.code}`,
      badges: ['ADJUST', delta > 0 ? `+${formatPlainNum(delta)}` : formatPlainNum(delta)],
      before: `${formatPlainNum(cur)} ${p.unit}`,
      after: `${formatPlainNum(nextQty)} ${p.unit} (${note})`,
    });
  }

  return { reviewRows, adjustRows, errors };
}

export function OpnameBulkGrid({
  products,
  categories,
  locations,
  stockByLocProd,
  opnameDrafts,
  setOpnameDrafts,
  opnameNotes,
  setOpnameNotes,
  defaultNote,
  setDefaultNote,
}: {
  products: Product[];
  categories: Category[];
  locations: Location[];
  stockByLocProd: Map<string, StockRow>;
  opnameDrafts: Map<string, string>;
  setOpnameDrafts: (next: Map<string, string>) => void;
  opnameNotes: Map<string, string>;
  setOpnameNotes: (next: Map<string, string>) => void;
  defaultNote: string;
  setDefaultNote: (note: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [catFilter, setCatFilter] = useState<string | null>(null);
  const [selectedLocId, setSelectedLocId] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<'all' | 'low' | 'zero'>('all');
  const [page, setPage] = useState(0);
  const pageSize = 60;

  const activeLocs = useMemo(() => locations.filter((l) => l.is_active), [locations]);
  const shownLocs = useMemo(
    () => (selectedLocId === 'ALL' ? activeLocs : activeLocs.filter((l) => l.id === selectedLocId)),
    [activeLocs, selectedLocId],
  );

  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);

  const filteredProducts = useMemo(() => {
    return products
      .filter((p) => p.is_active)
      .filter((p) => !catFilter || p.category_id === catFilter)
      .filter((p) => {
        if (words.length && !words.every((w) => p.name.toLowerCase().includes(w) || p.barcode.toLowerCase().includes(w))) {
          return false;
        }
        if (statusFilter === 'all') return true;
        const rowsForLocs = shownLocs.map((l) => stockByLocProd.get(`${l.id}|${p.id}`));
        if (statusFilter === 'zero') return rowsForLocs.some((r) => (r?.qty ?? 0) <= 0);
        return rowsForLocs.some((r) => !!r?.is_low);
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [products, catFilter, words, statusFilter, shownLocs, stockByLocProd]);

  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / pageSize));
  const safePage = Math.min(page, totalPages - 1);
  const pageProducts = filteredProducts.slice(safePage * pageSize, (safePage + 1) * pageSize);

  function setCellCount(locationId: string, productId: string, curQty: number, text: string) {
    const k = `${locationId}|${productId}`;
    const next = new Map(opnameDrafts);
    const cleaned = text.trim().replace(',', '.');
    if (!cleaned || Number(cleaned) === curQty) {
      next.delete(k);
    } else {
      next.set(k, text);
    }
    setOpnameDrafts(next);
  }

  return (
    <View style={{ gap: 12 }}>
      <Card style={{ gap: 10 }}>
        <View style={[styles.row, { justifyContent: 'space-between', flexWrap: 'wrap', alignItems: 'center' }]}>
          <View style={{ flex: 1 }}>
            <Text style={styles.title}>Stock & Opname Matrix (Audited ADJUST Movements Only)</Text>
            <Text style={styles.muted}>
              Never overwrites balances silently: every count change runs through import_adjustments and stamps &quot;Updated with WEB (ADJUST)&quot;.
            </Text>
          </View>
        </View>

        <View style={[styles.row, { flexWrap: 'wrap', gap: 10 }]}>
          <TextInput
            style={[styles.input, { flex: 1.4, minWidth: 260 }]}
            placeholder="Search SKU or Barcode..."
            placeholderTextColor={colors.muted}
            value={search}
            onChangeText={(t) => {
              setSearch(t);
              setPage(0);
            }}
          />
          <TextInput
            style={[styles.input, { flex: 1, minWidth: 220 }]}
            placeholder="Default Adjustment Note (e.g. Monthly Stock Opname)"
            placeholderTextColor={colors.muted}
            value={defaultNote}
            onChangeText={setDefaultNote}
            maxLength={120}
          />
        </View>

        <View style={[styles.row, { flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }]}>
          <View style={styles.chipRow}>
            <Chip label="All Locations" active={selectedLocId === 'ALL'} onPress={() => setSelectedLocId('ALL')} />
            {activeLocs.map((l) => (
              <Chip
                key={l.id}
                label={`${l.code} · ${l.name}`}
                active={selectedLocId === l.id}
                onPress={() => setSelectedLocId(l.id)}
              />
            ))}
          </View>

          <View style={styles.chipRow}>
            <Chip label="All Status" active={statusFilter === 'all'} onPress={() => { setStatusFilter('all'); setPage(0); }} />
            <Chip label="ZERO Only" active={statusFilter === 'zero'} color={colors.out} onPress={() => { setStatusFilter('zero'); setPage(0); }} />
            <Chip label="LOW Stock Only" active={statusFilter === 'low'} color={colors.warn} onPress={() => { setStatusFilter('low'); setPage(0); }} />
          </View>
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ gap: 8 }}>
          <Chip label="All Categories" active={catFilter === null} onPress={() => { setCatFilter(null); setPage(0); }} />
          {categories.map((c) => (
            <Chip
              key={c.id}
              label={c.name}
              active={catFilter === c.id}
              onPress={() => {
                setCatFilter(catFilter === c.id ? null : c.id);
                setPage(0);
              }}
            />
          ))}
        </ScrollView>
      </Card>

      <Card style={{ padding: 10, gap: 8 }}>
        <View style={[styles.row, { justifyContent: 'space-between' }]}>
          <Text style={styles.muted}>{filteredProducts.length} active SKUs across {shownLocs.length} location(s)</Text>
          {totalPages > 1 && (
            <View style={styles.chipRow}>
              <Chip label="‹ Prev" active={false} onPress={() => setPage(Math.max(0, safePage - 1))} />
              <Text style={{ fontWeight: '700' }}>
                Page {safePage + 1} / {totalPages}
              </Text>
              <Chip label="Next ›" active={false} onPress={() => setPage(Math.min(totalPages - 1, safePage + 1))} />
            </View>
          )}
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View style={{ minWidth: 620 + shownLocs.length * 330 }}>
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
              <Text style={[styles.label, { width: 115 }]}>Code</Text>
              <Text style={[styles.label, { width: 265 }]}>Item Name</Text>
              <Text style={[styles.label, { width: 70 }]}>Unit</Text>
              <Text style={[styles.label, { width: 95, textAlign: 'right' }]}>Wt/Unit (KG)</Text>
              {shownLocs.map((loc) => (
                <Text key={loc.id} style={[styles.label, { width: 320, color: colors.primary }]}>
                  {loc.code} · Cur → New Count · Delta · Weight · Note
                </Text>
              ))}
            </View>

            {pageProducts.map((p) => (
              <View
                key={p.id}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  paddingVertical: 8,
                  paddingHorizontal: 8,
                  borderBottomWidth: 1,
                  borderBottomColor: colors.border,
                  gap: 8,
                }}
              >
                <Text style={{ width: 115, color: colors.muted, fontSize: fs(12) }}>{p.barcode}</Text>
                <Text style={{ width: 265, color: colors.text, fontWeight: '700', fontSize: fs(13) }} numberOfLines={2}>
                  {p.name}
                </Text>
                <Text style={{ width: 70, color: colors.text }}>{p.unit}</Text>
                <Text style={{ width: 95, textAlign: 'right', color: colors.muted }}>
                  {p.weight_kg != null ? formatWeightKg(p.weight_kg) : p.unit.toUpperCase() === 'KG' ? '1' : '—'}
                </Text>

                {shownLocs.map((loc) => {
                  const key = `${loc.id}|${p.id}`;
                  const row = stockByLocProd.get(key);
                  const cur = row?.qty ?? 0;
                  const draftVal = opnameDrafts.get(key);
                  const hasDraft = draftVal !== undefined;
                  const parsed = hasDraft ? Number(draftVal.trim().replace(',', '.')) : cur;
                  const valid = !hasDraft || (Number.isFinite(parsed) && parsed >= 0 && (allowsDecimals(p.unit) || Number.isInteger(parsed)));
                  const effectiveQty = valid ? parsed : cur;
                  const delta = effectiveQty - cur;
                  const totalWt = totalWeightKg(effectiveQty, p);
                  const status = effectiveQty <= 0 ? 'ZERO' : p.min_stock > 0 && effectiveQty <= p.min_stock ? 'LOW' : 'OK';

                  return (
                    <View
                      key={loc.id}
                      style={{
                        width: 320,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 6,
                        padding: 4,
                        borderRadius: 8,
                        backgroundColor: !valid ? '#FEF2F2' : hasDraft ? '#EFF6FF' : colors.bg,
                      }}
                    >
                      <Text style={{ width: 45, textAlign: 'right', fontWeight: '700', color: colors.text }}>
                        {formatPlainNum(cur)}
                      </Text>
                      <TextInput
                        style={[
                          styles.input,
                          {
                            width: 68,
                            paddingVertical: 4,
                            backgroundColor: colors.card,
                            textAlign: 'right',
                            borderColor: !valid ? colors.out : hasDraft ? colors.primary : colors.border,
                          },
                        ]}
                        placeholder={formatPlainNum(cur)}
                        placeholderTextColor={colors.muted}
                        value={draftVal ?? ''}
                        keyboardType="decimal-pad"
                        onChangeText={(txt) => setCellCount(loc.id, p.id, cur, txt)}
                      />
                      <Text
                        style={{
                          width: 44,
                          fontSize: fs(12),
                          fontWeight: '800',
                          textAlign: 'right',
                          color: delta > 0 ? colors.in : delta < 0 ? colors.out : colors.muted,
                        }}
                      >
                        {delta === 0 ? '0' : delta > 0 ? `+${formatPlainNum(delta)}` : formatPlainNum(delta)}
                      </Text>
                      <Text style={{ width: 55, fontSize: fs(11), textAlign: 'right', color: colors.primary }}>
                        {totalWt > 0 ? `${formatWeightKg(totalWt)}kg` : status}
                      </Text>
                      <TextInput
                        style={[styles.input, { flex: 1, paddingVertical: 4, backgroundColor: colors.card, fontSize: fs(11) }]}
                        placeholder="Note"
                        placeholderTextColor={colors.muted}
                        value={opnameNotes.get(key) ?? ''}
                        onChangeText={(note) => {
                          const nextNotes = new Map(opnameNotes);
                          if (!note) nextNotes.delete(key);
                          else nextNotes.set(key, note);
                          setOpnameNotes(nextNotes);
                        }}
                      />
                    </View>
                  );
                })}
              </View>
            ))}
          </View>
        </ScrollView>
      </Card>
    </View>
  );
}
