import { router, useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { Alert, FlatList, Pressable, RefreshControl, View } from 'react-native';
import { Button, Card, Chip, Empty, styles, Text } from '../components/ui';
import {
  formatQty,
  listLocations,
  listStockShortages,
  resolveStockShortage,
  stockForProducts,
  type ShortageResolveMode,
} from '../lib/api';
import { useLocationAccess, useRole } from '../lib/auth';
import { can } from '../lib/roles';
import { colors, fs } from '../lib/theme';
import { timeAgo } from '../lib/time';
import type { Location, ShortageStatus, StockShortageRow } from '../lib/types';

/**
 * Stock Consolidation screen: tracks every Out / Transfer from Stock Oversee or OverCam
 * that exceeded on-hand stock so main inventory stays >= 0 while missing qty is reconciled.
 */
export default function ShortagesScreen() {
  const canAccess = useLocationAccess();
  const role = useRole();
  const canWriteOffShortage = can.adjustStock(role);
  const canReconcileIn = can.moveStock(role);
  const [filter, setFilter] = useState<'open' | 'history'>('open');
  const [locFilter, setLocFilter] = useState<string | null>(null);
  const [locations, setLocations] = useState<Location[]>([]);
  const [rows, setRows] = useState<StockShortageRow[]>([]);
  const [onHandByKey, setOnHandByKey] = useState<Map<string, number>>(new Map());
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [locs, items] = await Promise.all([
        listLocations().catch(() => [] as Location[]),
        listStockShortages({ limit: 300 }),
      ]);
      setLocations(locs.filter((l) => canAccess(l.id)));
      setRows(items);
      const productIds = [...new Set(items.filter((x) => x.status === 'open').map((x) => x.product_id))];
      if (productIds.length) {
        const stocks = await stockForProducts(productIds).catch(() => []);
        const map = new Map<string, number>();
        for (const s of stocks) map.set(`${s.location_id}|${s.product_id}`, s.qty);
        setOnHandByKey(map);
      } else {
        setOnHandByKey(new Map());
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [canAccess]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const openCount = useMemo(() => rows.filter((r) => r.status === 'open').length, [rows]);
  const historyCount = useMemo(() => rows.filter((r) => r.status !== 'open').length, [rows]);

  const shown = useMemo(
    () =>
      rows.filter((r) => {
        const matchTab = filter === 'open' ? r.status === 'open' : r.status !== 'open';
        const matchLoc = !locFilter || r.location_id === locFilter;
        return matchTab && matchLoc;
      }),
    [rows, filter, locFilter],
  );

  function confirmResolve(s: StockShortageRow, mode: ShortageResolveMode, title: string, message: string, button: string) {
    Alert.alert(title, message, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: button,
        style: mode === 'dismiss' ? 'destructive' : 'default',
        onPress: async () => {
          setBusyId(s.id);
          try {
            await resolveStockShortage(s.id, mode);
            await load();
          } catch (e) {
            Alert.alert('Could not update', (e as Error).message);
          } finally {
            setBusyId(null);
          }
        },
      },
    ]);
  }

  const statusColor = (status: ShortageStatus) =>
    status === 'open' ? colors.out : status === 'resolved' ? colors.in : colors.muted;

  return (
    <View style={styles.screen}>
      <FlatList
        data={shown}
        keyExtractor={(s) => s.id}
        contentContainerStyle={[styles.pad, { paddingBottom: 40 }]}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
        ListHeaderComponent={
          <View style={{ gap: 10, marginBottom: 4 }}>
            <Card style={{ gap: 4 }}>
              <Text style={styles.title}>Minus-Stock Consolidation</Text>
              <Text style={styles.muted}>
                Main stock never drops below 0. When Out or Transfer exceeds available stock (in Stock Oversee or
                OverCam), the deficit stays here until missing IN is recorded or stock is counted.
              </Text>
            </Card>
            <View style={styles.chipRow}>
              <Chip
                label={`Open (${openCount})`}
                active={filter === 'open'}
                color={colors.out}
                onPress={() => setFilter('open')}
              />
              <Chip
                label={`History (${historyCount})`}
                active={filter === 'history'}
                color={colors.in}
                onPress={() => setFilter('history')}
              />
            </View>
            {locations.length > 1 && (
              <View style={styles.chipRow}>
                <Chip label="All locations" active={locFilter === null} onPress={() => setLocFilter(null)} />
                {locations.map((l) => (
                  <Chip
                    key={l.id}
                    label={l.code}
                    active={locFilter === l.id}
                    onPress={() => setLocFilter(l.id)}
                  />
                ))}
              </View>
            )}
            {error && <Text style={{ color: colors.out }}>{error}</Text>}
          </View>
        }
        ListEmptyComponent={
          loading ? undefined : (
            <Empty
              text={
                filter === 'open'
                  ? 'No missing stock to reconcile right now.'
                  : 'No reconciled or dismissed shortages yet.'
              }
            />
          )
        }
        renderItem={({ item: s }) => {
          const onHand = onHandByKey.get(`${s.location_id}|${s.product_id}`) ?? 0;
          const canEdit = s.status === 'open' && canAccess(s.location_id) && canReconcileIn;
          const enoughNow = onHand >= s.missing_qty;
          const isOvercam = s.job_ref && s.job_ref !== 'STOCK-OVERSEE';
          return (
            <Card style={{ borderLeftWidth: 5, borderLeftColor: statusColor(s.status), gap: 6 }}>
              <View style={[styles.row, { justifyContent: 'space-between' }]}>
                <Text style={[styles.label, { color: statusColor(s.status) }]}>
                  {s.kind} · {s.location_code}
                  {s.to_location_code ? ` → ${s.to_location_code}` : ''}
                  {isOvercam ? ` · OverCam (${s.job_ref})` : ' · Stock Oversee'}
                </Text>
                <Text style={styles.muted}>{timeAgo(s.scanned_at)}</Text>
              </View>

              <Pressable onPress={() => router.push(`/product/${s.product_id}`)}>
                <Text style={styles.title}>{s.product_name}</Text>
                <Text style={styles.muted}>
                  {s.barcode}
                  {s.grade_name ? ` · Grade ${s.grade_name}` : ''}
                </Text>
              </Pressable>

              <View style={[styles.row, { flexWrap: 'wrap', gap: 12 }]}>
                <Text style={{ color: colors.text }}>
                  Requested: <Text style={{ fontWeight: '700' }}>{formatQty(s.requested_qty)} {s.unit}</Text>
                </Text>
                <Text style={{ color: colors.text }}>
                  Deducted: <Text style={{ fontWeight: '700' }}>{formatQty(s.deducted_qty)} {s.unit}</Text>
                </Text>
                <Text style={{ color: s.status === 'open' ? colors.out : colors.text, fontWeight: '800' }}>
                  Missing: {formatQty(s.missing_qty)} {s.unit}
                </Text>
              </View>

              {(s.customer_name || s.truck_plate || s.actor_name || s.note) && (
                <Text style={styles.muted}>
                  {[
                    s.customer_name || null,
                    s.truck_plate || null,
                    s.actor_name ? `by ${s.actor_name}` : null,
                    s.note || null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              )}

              {s.status === 'open' ? (
                <>
                  <Text style={{ color: enoughNow ? colors.in : colors.warn, fontWeight: '600', fontSize: fs(13) }}>
                    Current stock at {s.location_code}: {formatQty(onHand)} {s.unit}
                    {enoughNow
                      ? ' — ready to deduct missing qty'
                      : ` — record at least ${formatQty(s.missing_qty)} IN first`}
                  </Text>
                  {canEdit && (
                    <View style={{ gap: 8, marginTop: 4 }}>
                      {enoughNow && (
                        <Button
                          title={`Deduct missing ${formatQty(s.missing_qty)} ${s.unit}`}
                          color={colors.in}
                          loading={busyId === s.id}
                          onPress={() =>
                            confirmResolve(
                              s,
                              'deduct_remaining',
                              'Deduct missing stock?',
                              `This deducts ${formatQty(s.missing_qty)} ${s.unit} of ${s.product_name} from ${s.location_code} and closes this shortage.`,
                              'Deduct & Close',
                            )
                          }
                        />
                      )}
                      {canWriteOffShortage ? (
                        <View style={styles.row}>
                          <Button
                            title="Mark counted"
                            variant="outline"
                            style={{ flex: 1 }}
                            loading={busyId === s.id}
                            onPress={() =>
                              confirmResolve(
                                s,
                                'mark_counted',
                                'Mark counted?',
                                'Close this shortage after verifying physical stock (without deducting extra qty).',
                                'Mark counted',
                              )
                            }
                          />
                          <Button
                            title="Dismiss"
                            variant="outline"
                            color={colors.muted}
                            style={{ flex: 1 }}
                            loading={busyId === s.id}
                            onPress={() =>
                              confirmResolve(
                                s,
                                'dismiss',
                                'Dismiss shortage?',
                                'Mark this shortage as a mistake or duplicate entry.',
                                'Dismiss',
                              )
                            }
                          />
                        </View>
                      ) : (
                        <Text style={styles.muted}>
                          Team Leader or Oversee verification is required to mark counted or dismiss shortages.
                        </Text>
                      )}
                    </View>
                  )}
                </>
              ) : (
                <Text style={styles.muted}>
                  {s.status === 'resolved' ? 'Resolved' : 'Dismissed'}
                  {s.resolved_by_name ? ` by ${s.resolved_by_name}` : ''}
                  {s.resolved_at ? ` · ${new Date(s.resolved_at).toLocaleString()}` : ''}
                  {s.resolution_note ? ` · ${s.resolution_note}` : ''}
                </Text>
              )}
            </Card>
          );
        }}
      />
    </View>
  );
}
