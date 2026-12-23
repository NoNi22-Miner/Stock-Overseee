import { router, useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { Alert, Platform, Pressable, ScrollView, TextInput, useWindowDimensions, View } from 'react-native';
import { KeyboardScrollView } from '../components/KeyboardView';
import { Button, Card, Chip, Empty, Field, styles, Text } from '../components/ui';
import { formatQty, listExtractedCustomers, listLocations } from '../lib/api';
import {
  buildCustomerCsv,
  buildCustomerDirectoryTable,
  formatCustomerSources,
} from '../lib/customerExport';
import { useLocationAccess } from '../lib/auth';
import { formatLocalDate, localDateRangeToIso } from '../lib/docTime';
import { CSV_MIME, saveAndShareBytes, XLSX_MIME } from '../lib/fileDownload';
import { colors, fs } from '../lib/theme';
import type { ExtractedCustomerRow, Location } from '../lib/types';
import { writeXlsx } from '../lib/xlsx';

type SourceFilter = 'all' | 'both' | 'overcam' | 'oversee';
type DatePreset = 'all' | 'today' | '7d' | '30d' | 'custom';

function daysAgoDate(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return formatLocalDate(d);
}

function formatDateTimeShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${formatLocalDate(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export default function CustomersDirectoryScreen() {
  const canUse = useLocationAccess();
  const { width } = useWindowDimensions();
  const isWide = width >= 920;

  const [rows, setRows] = useState<ExtractedCustomerRow[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState<'xlsx' | 'csv' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [locationId, setLocationId] = useState<string | null>(null);
  const [datePreset, setDatePreset] = useState<DatePreset>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [tableView, setTableView] = useState(Platform.OS === 'web' && isWide);

  const mounted = useRef(true);

  const applyPreset = (preset: DatePreset) => {
    setDatePreset(preset);
    const today = formatLocalDate();
    if (preset === 'all') {
      setFromDate('');
      setToDate('');
    } else if (preset === 'today') {
      setFromDate(today);
      setToDate(today);
    } else if (preset === '7d') {
      setFromDate(daysAgoDate(6));
      setToDate(today);
    } else if (preset === '30d') {
      setFromDate(daysAgoDate(29));
      setToDate(today);
    }
  };

  const bounds = useMemo(() => localDateRangeToIso(fromDate, toDate), [fromDate, toDate]);

  const load = useCallback(async () => {
    if (bounds.error) {
      setError(bounds.error);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [custs, locs] = await Promise.all([
        listExtractedCustomers({
          fromIso: bounds.fromIso,
          toIso: bounds.toIso,
          locationId,
        }),
        listLocations(true),
      ]);
      if (!mounted.current) return;
      setRows(custs);
      setLocations(locs.filter((l) => canUse(l.id)));
    } catch (e) {
      if (mounted.current) setError((e as Error).message);
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [bounds.error, bounds.fromIso, bounds.toIso, canUse, locationId]);

  useFocusEffect(
    useCallback(() => {
      mounted.current = true;
      load();
      return () => {
        mounted.current = false;
      };
    }, [load]),
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (sourceFilter === 'both' && !(r.in_overcam && r.in_stock_oversee)) return false;
      if (sourceFilter === 'overcam' && (!r.in_overcam || r.in_stock_oversee)) return false;
      if (sourceFilter === 'oversee' && (!r.in_stock_oversee || r.in_overcam)) return false;

      if (!q) return true;
      const haystack = [
        r.customer_name,
        ...(r.containers ?? []),
        ...(r.truck_plates ?? []),
        ...(r.doc_refs ?? []),
        ...(r.locations ?? []),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [rows, search, sourceFilter]);

  const stats = useMemo(() => {
    let overcam = 0;
    let oversee = 0;
    let both = 0;
    let shortages = 0;
    for (const r of filtered) {
      if (r.in_overcam) overcam += 1;
      if (r.in_stock_oversee) oversee += 1;
      if (r.in_overcam && r.in_stock_oversee) both += 1;
      if ((r.shortage_count ?? 0) > 0) shortages += 1;
    }
    return { total: filtered.length, overcam, oversee, both, shortages };
  }, [filtered]);

  async function handleExport(kind: 'xlsx' | 'csv') {
    if (!filtered.length) {
      Alert.alert('Nothing to export', 'No customers match the current filter.');
      return;
    }
    setExporting(kind);
    try {
      const stamp = formatLocalDate();
      if (kind === 'xlsx') {
        const bytes = writeXlsx(buildCustomerDirectoryTable(filtered), 'Customer List');
        await saveAndShareBytes(`customer-directory-${stamp}.xlsx`, bytes, XLSX_MIME, 'Customer List (.xlsx)');
      } else {
        const csvText = `\uFEFF${buildCustomerCsv(filtered)}`;
        const bytes = new TextEncoder().encode(csvText);
        await saveAndShareBytes(`customer-directory-${stamp}.csv`, bytes, CSV_MIME, 'Customer List (.csv)');
      }
    } catch (e) {
      Alert.alert('Export failed', (e as Error).message);
    } finally {
      setExporting(null);
    }
  }

  return (
    <KeyboardScrollView style={styles.screen} contentContainerStyle={[styles.pad, { paddingBottom: 60, gap: 12 }]}>
      <Card style={{ gap: 8 }}>
        <View style={[styles.row, { justifyContent: 'space-between', flexWrap: 'wrap' }]}>
          <View style={{ flex: 1, minWidth: 220 }}>
            <Text style={styles.title}>Customer List (OverCam + Stock Overseee)</Text>
            <Text style={styles.muted}>
              Unified directory extracted from OverCam jobs, DO/TGO/OTC movements, Drive logs, and Missing shortages.
            </Text>
          </View>
          <View style={styles.chipRow}>
            <Chip
              label={tableView ? 'Card View' : 'Table View'}
              active={tableView}
              onPress={() => setTableView((v) => !v)}
            />
            <Chip label={loading ? 'Refreshing…' : '⟳ Refresh'} active={false} onPress={load} />
          </View>
        </View>

        {/* Export Bar */}
        <View style={[styles.row, { flexWrap: 'wrap' }]}>
          <Button
            title={`Download Excel (${filtered.length})`}
            style={{ flex: 1, minWidth: 160 }}
            loading={exporting === 'xlsx'}
            onPress={() => handleExport('xlsx')}
          />
          <Button
            title="Download CSV"
            variant="outline"
            style={{ flex: 1, minWidth: 140 }}
            loading={exporting === 'csv'}
            onPress={() => handleExport('csv')}
          />
          <Button
            title="CSO Workbook"
            variant="outline"
            color={colors.muted}
            onPress={() => router.push('/export')}
          />
        </View>
      </Card>

      {/* Filters */}
      <Card style={{ gap: 10 }}>
        <TextInput
          style={styles.input}
          placeholder="Search customer, container no, truck plate, DJ/DO ref, or warehouse..."
          placeholderTextColor={colors.muted}
          value={search}
          onChangeText={setSearch}
        />

        <View style={styles.chipRow}>
          <Chip label="All Sources" active={sourceFilter === 'all'} onPress={() => setSourceFilter('all')} />
          <Chip label="Both Apps" active={sourceFilter === 'both'} onPress={() => setSourceFilter('both')} />
          <Chip label="OverCam Only" active={sourceFilter === 'overcam'} onPress={() => setSourceFilter('overcam')} />
          <Chip label="OverSee Only" active={sourceFilter === 'oversee'} onPress={() => setSourceFilter('oversee')} />
        </View>

        <View style={styles.chipRow}>
          {(
            [
              ['all', 'All Dates'],
              ['today', 'Today'],
              ['7d', 'Last 7d'],
              ['30d', 'Last 30d'],
              ['custom', 'Custom Range'],
            ] as [DatePreset, string][]
          ).map(([key, label]) => (
            <Chip key={key} label={label} active={datePreset === key} onPress={() => applyPreset(key)} />
          ))}
        </View>

        {datePreset === 'custom' && (
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              <Field label="From (YYYY-MM-DD)" value={fromDate} onChangeText={setFromDate} placeholder="2026-12-01" />
            </View>
            <View style={{ flex: 1 }}>
              <Field label="To (YYYY-MM-DD)" value={toDate} onChangeText={setToDate} placeholder="2026-12-31" />
            </View>
          </View>
        )}

        {locations.length > 0 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            <Chip label="All Locations" active={!locationId} onPress={() => setLocationId(null)} />
            {locations.map((loc) => (
              <Chip
                key={loc.id}
                label={loc.code}
                active={locationId === loc.id}
                onPress={() => setLocationId((cur) => (cur === loc.id ? null : loc.id))}
              />
            ))}
          </ScrollView>
        )}

        {error && <Text style={{ color: colors.out, fontWeight: '600' }}>{error}</Text>}
      </Card>

      {/* KPI Badges */}
      <View style={[styles.row, { flexWrap: 'wrap' }]}>
        {[
          { label: 'Total Customers', value: stats.total, color: colors.primary },
          { label: 'OverCam Jobs', value: stats.overcam, color: colors.in },
          { label: 'Stock OverSee', value: stats.oversee, color: colors.adjust },
          { label: 'In Both', value: stats.both, color: colors.transfer },
          { label: 'With Shortages', value: stats.shortages, color: colors.warn },
        ].map((kpi) => (
          <Card key={kpi.label} style={{ flex: 1, minWidth: 115, padding: 10 }}>
            <Text style={styles.muted}>{kpi.label}</Text>
            <Text style={{ fontSize: fs(20), fontWeight: '800', color: kpi.color }}>{kpi.value}</Text>
          </Card>
        ))}
      </View>

      {filtered.length === 0 ? (
        <Empty text={loading ? 'Loading customers...' : 'No customers matched these filters.'} />
      ) : tableView ? (
        <Card style={{ padding: 10 }}>
          <ScrollView horizontal showsHorizontalScrollIndicator>
            <View style={{ minWidth: 1060, gap: 6 }}>
              <View
                style={{
                  flexDirection: 'row',
                  paddingVertical: 8,
                  paddingHorizontal: 10,
                  backgroundColor: colors.bg,
                  borderRadius: 8,
                  gap: 10,
                }}
              >
                <Text style={[styles.label, { width: 200 }]}>Customer</Text>
                <Text style={[styles.label, { width: 150 }]}>Sources</Text>
                <Text style={[styles.label, { width: 110 }]}>OverCam</Text>
                <Text style={[styles.label, { width: 120 }]}>OverSee Moves</Text>
                <Text style={[styles.label, { width: 120 }]}>IN / OUT Qty</Text>
                <Text style={[styles.label, { width: 140 }]}>Containers / Plates</Text>
                <Text style={[styles.label, { width: 160 }]}>Sample Refs</Text>
                <Text style={[styles.label, { width: 120 }]}>Last Seen</Text>
              </View>

              {filtered.map((r) => (
                <Pressable
                  key={r.customer_key}
                  onPress={() => router.push({ pathname: '/journal', params: { q: r.customer_name } })}
                  style={{
                    flexDirection: 'row',
                    paddingVertical: 10,
                    paddingHorizontal: 10,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.border,
                    gap: 10,
                    alignItems: 'center',
                  }}
                >
                  <View style={{ width: 200, gap: 2 }}>
                    <Text style={{ color: colors.text, fontWeight: '700' }}>{r.customer_name}</Text>
                    <Text style={styles.muted}>{(r.locations ?? []).join(', ') || 'All Warehouses'}</Text>
                  </View>
                  <Text style={{ width: 150, color: colors.primary, fontWeight: '700' }}>
                    {formatCustomerSources(r)}
                  </Text>
                  <Text style={{ width: 110, color: colors.text }}>
                    {r.overcam_jobs_count} job{r.overcam_jobs_count === 1 ? '' : 's'}
                    {r.overcam_jobs_count > 0 ? ` (${r.muat_count}M/${r.bongkar_count}B)` : ''}
                  </Text>
                  <Text style={{ width: 120, color: colors.text }}>
                    {r.oversee_moves_count} ({r.in_moves_count}I/{r.out_moves_count}O/{r.adjust_moves_count}A)
                  </Text>
                  <Text style={{ width: 120, color: colors.text }}>
                    +{formatQty(r.total_in_qty)} / -{formatQty(r.total_out_qty)}
                  </Text>
                  <Text style={{ width: 140, color: colors.muted }} numberOfLines={2}>
                    {[...(r.containers ?? []), ...(r.truck_plates ?? [])].join(', ') || '—'}
                  </Text>
                  <Text style={{ width: 160, color: colors.muted }} numberOfLines={2}>
                    {(r.doc_refs ?? []).join(', ') || '—'}
                  </Text>
                  <View style={{ width: 120 }}>
                    <Text style={{ color: colors.text, fontSize: fs(12) }}>{formatDateTimeShort(r.last_seen_at)}</Text>
                    {(r.shortage_count ?? 0) > 0 && (
                      <Text style={{ color: colors.warn, fontSize: fs(11), fontWeight: '700' }}>
                        {r.shortage_count} missing
                      </Text>
                    )}
                  </View>
                </Pressable>
              ))}
            </View>
          </ScrollView>
        </Card>
      ) : (
        filtered.map((r) => (
          <Card key={r.customer_key} style={{ gap: 6 }}>
            <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'flex-start' }]}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={styles.title}>{r.customer_name}</Text>
                <Text style={{ color: colors.primary, fontWeight: '700', fontSize: fs(12) }}>
                  {formatCustomerSources(r)}
                  {(r.locations ?? []).length ? ` · ${r.locations.join(', ')}` : ''}
                </Text>
              </View>
              {(r.shortage_count ?? 0) > 0 && (
                <View style={{ backgroundColor: colors.warnBg, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 }}>
                  <Text style={{ color: colors.warn, fontSize: fs(11), fontWeight: '800' }}>
                    {r.shortage_count} Missing
                  </Text>
                </View>
              )}
            </View>

            <View style={[styles.row, { flexWrap: 'wrap' }]}>
              <Text style={styles.muted}>
                OverCam: {r.overcam_jobs_count} ({r.muat_count} Muat, {r.bongkar_count} Bongkar)
              </Text>
              <Text style={styles.muted}>
                · OverSee: {r.oversee_moves_count} ({r.in_moves_count} IN, {r.out_moves_count} OUT, {r.adjust_moves_count} Adj)
              </Text>
            </View>

            <View style={[styles.row, { justifyContent: 'space-between', flexWrap: 'wrap' }]}>
              <Text style={{ color: colors.text, fontWeight: '600' }}>
                Qty: +{formatQty(r.total_in_qty)} IN · -{formatQty(r.total_out_qty)} OUT
              </Text>
              <Text style={styles.muted}>Last: {formatDateTimeShort(r.last_seen_at)}</Text>
            </View>

            {((r.containers ?? []).length > 0 || (r.truck_plates ?? []).length > 0) && (
              <Text style={styles.muted}>
                Containers / Plates: {[...(r.containers ?? []), ...(r.truck_plates ?? [])].join(', ')}
              </Text>
            )}
            {(r.doc_refs ?? []).length > 0 && (
              <Text style={styles.muted} numberOfLines={2}>
                Refs: {r.doc_refs.join(', ')}
              </Text>
            )}
          </Card>
        ))
      )}
    </KeyboardScrollView>
  );
}
