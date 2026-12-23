import { File, Paths } from 'expo-file-system';
import { router, useFocusEffect } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { useCallback, useMemo, useState } from 'react';
import { Alert, Platform, ScrollView, View } from 'react-native';
import { KeyboardScrollView } from '../components/KeyboardView';
import { Button, Card, Chip, Field, styles, Text } from '../components/ui';
import {
  formatQty,
  getMyTeam,
  listAllDailyJournal,
  listAllHistory,
  listAllShortages,
  listAllTransfers,
  listExtractedCustomers,
  listLocations,
  listMyStock,
  listProducts,
} from '../lib/api';
import { useLocationAccess, useRole } from '../lib/auth';
import { buildCsoSheets, buildCsoWorkbook } from '../lib/csoExport';
import { buildCsv, formatLocalDate, localDateRangeToIso } from '../lib/docTime';
import { can } from '../lib/roles';
import { useRecognition } from '../lib/recognition';
import { colors, fs } from '../lib/theme';
import type {
  DailyJournalRow,
  ExtractedCustomerRow,
  Location,
  MovementRow,
  Product,
  StockRow,
  StockShortageRow,
  Transfer,
} from '../lib/types';
import { writeXlsx } from '../lib/xlsx';

type Preset = 'today' | '7d' | '30d' | 'all' | 'custom';

function daysAgoDate(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return formatLocalDate(d);
}

async function deliverFile(filename: string, bytes: Uint8Array, mimeType: string, dialogTitle: string) {
  if (Platform.OS === 'web') {
    const blob = new Blob([bytes as BlobPart], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return;
  }
  const file = new File(Paths.cache, filename);
  file.create({ overwrite: true });
  await file.write(bytes);
  await Sharing.shareAsync(file.uri, { mimeType, dialogTitle });
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const CSV_MIME = 'text/csv';

/**
 * Full CSO Data Extract hub:
 * - Exports multi-sheet Audit Workbook (.xlsx: Summary, Stock On Hand, Movements, Consolidation, Transfers, Catalog Opname, Daily Journal)
 * - Or single-table XLSX / CSV files ready for CSO reconciliation & Excel review.
 */
export default function ExportScreen() {
  const role = useRole();
  const canImport = can.manageProducts(role);
  const canUseLoc = useLocationAccess();
  const { data: recData, docTypes } = useRecognition();

  const [preset, setPreset] = useState<Preset>('30d');
  const [fromDate, setFromDate] = useState(() => daysAgoDate(30));
  const [toDate, setToDate] = useState(() => formatLocalDate());
  const [locationId, setLocationId] = useState<string | null>(null);
  const [docTypeFilter, setDocTypeFilter] = useState<string | null>(null);
  const [includeJournal, setIncludeJournal] = useState(true);
  const [includeCustomers, setIncludeCustomers] = useState(true);

  const [teamName, setTeamName] = useState('Stock Oversee');
  const [locations, setLocations] = useState<Location[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [stock, setStock] = useState<StockRow[]>([]);
  const [movements, setMovements] = useState<MovementRow[]>([]);
  const [shortages, setShortages] = useState<StockShortageRow[]>([]);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [journalRows, setJournalRows] = useState<DailyJournalRow[]>([]);
  const [customers, setCustomers] = useState<ExtractedCustomerRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const bounds = useMemo(() => {
    if (preset === 'all') return { fromIso: null, toIso: null, error: null };
    return localDateRangeToIso(fromDate, toDate);
  }, [preset, fromDate, toDate]);

  const filterDocTypes = useMemo(() => {
    const out = [...docTypes];
    if (!out.includes('OVC')) out.push('OVC');
    return out;
  }, [docTypes]);

  const load = useCallback(async () => {
    if (bounds.error) {
      setError(bounds.error);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [team, locs, prods, st, moves, sh, tr, dj, cust] = await Promise.all([
        getMyTeam().catch(() => null),
        listLocations(true),
        listProducts(),
        listMyStock(),
        listAllHistory({
          locationId,
          docType: docTypeFilter,
          fromIso: bounds.fromIso,
          toIso: bounds.toIso,
        }),
        listAllShortages({ fromIso: bounds.fromIso, toIso: bounds.toIso }),
        listAllTransfers({ fromIso: bounds.fromIso, toIso: bounds.toIso }),
        listAllDailyJournal({
          locationId,
          fromIso: bounds.fromIso,
          toIso: bounds.toIso,
        }),
        listExtractedCustomers({
          locationId,
          fromIso: bounds.fromIso,
          toIso: bounds.toIso,
        }),
      ]);
      if (team?.name) setTeamName(team.name);
      const accessible = locs.filter((l) => canUseLoc(l.id));
      setLocations(accessible);
      setProducts(prods);
      setStock(locationId ? st.filter((s) => s.location_id === locationId) : st);
      setMovements(moves);
      setShortages(locationId ? sh.filter((s) => s.location_id === locationId) : sh);
      setTransfers(
        locationId ? tr.filter((t) => t.from_location_id === locationId || t.to_location_id === locationId) : tr,
      );
      setJournalRows(dj);
      setCustomers(cust);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [bounds.fromIso, bounds.toIso, bounds.error, locationId, docTypeFilter, canUseLoc]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  function choosePreset(p: Preset) {
    setPreset(p);
    const today = formatLocalDate();
    if (p === 'today') {
      setFromDate(today);
      setToDate(today);
    } else if (p === '7d') {
      setFromDate(daysAgoDate(7));
      setToDate(today);
    } else if (p === '30d') {
      setFromDate(daysAgoDate(30));
      setToDate(today);
    } else if (p === 'all') {
      setFromDate('');
      setToDate('');
    }
  }

  const chosenLocation = locations.find((l) => l.id === locationId) ?? null;

  const extractInput = useMemo(
    () => ({
      teamName,
      fromDate: preset === 'all' ? 'All Time' : fromDate,
      toDate: preset === 'all' ? 'Today' : toDate,
      locationCode: chosenLocation?.code ?? null,
      locations,
      products,
      stock,
      movements,
      shortages,
      transfers,
      terms: recData.terms,
      journalRows: includeJournal ? journalRows : undefined,
      customers: includeCustomers ? customers : undefined,
    }),
    [
      teamName,
      preset,
      fromDate,
      toDate,
      chosenLocation,
      locations,
      products,
      stock,
      movements,
      shortages,
      transfers,
      recData.terms,
      includeJournal,
      journalRows,
      includeCustomers,
      customers,
    ],
  );

  const openShortageList = shortages.filter((s) => s.status === 'open');
  const totalMissing = openShortageList.reduce((acc, s) => acc + s.missing_qty, 0);

  async function runExport(key: string, fn: () => Promise<void>) {
    if (bounds.error) {
      Alert.alert('Check dates', bounds.error);
      return;
    }
    setBusyKey(key);
    try {
      await fn();
    } catch (e) {
      Alert.alert('Export failed', (e as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function exportFullWorkbook() {
    const stamp = formatLocalDate();
    const locSuffix = chosenLocation ? `-${chosenLocation.code}` : '';
    const bytes = buildCsoWorkbook(extractInput);
    await deliverFile(`CSO-Extract${locSuffix}-${stamp}.xlsx`, bytes, XLSX_MIME, 'Export Full CSO Workbook');
  }

  async function exportSingleSheet(sheetName: string, slug: string, format: 'xlsx' | 'csv') {
    const sheet = buildCsoSheets(extractInput).find((s) => s.name === sheetName);
    if (!sheet) return;
    const stamp = formatLocalDate();
    const locSuffix = chosenLocation ? `-${chosenLocation.code}` : '';
    if (format === 'csv') {
      await deliverFile(`${slug}${locSuffix}-${stamp}.csv`, buildCsv(sheet.rows), CSV_MIME, `Export ${sheetName} CSV`);
    } else {
      await deliverFile(
        `${slug}${locSuffix}-${stamp}.xlsx`,
        writeXlsx(sheet.rows, sheet.name, {
          numericCols: sheet.numericCols,
          integerCols: sheet.integerCols,
          freezeHeader: sheet.freezeHeader,
          autoFilter: sheet.autoFilter,
        }),
        XLSX_MIME,
        `Export ${sheetName} Excel`,
      );
    }
  }

  return (
    <KeyboardScrollView style={styles.screen} contentContainerStyle={[styles.pad, { paddingBottom: 48 }]}>
      <View style={styles.row}>
        {canImport && (
          <Chip label="← Import / Photo" active={false} color={colors.primary} onPress={() => router.replace('/import')} />
        )}
        <Chip label="Export / Extract CSO" active color={colors.primary} onPress={() => {}} />
        <Chip label="Customer List →" active={false} color={colors.transfer} onPress={() => router.push('/customers')} />
      </View>

      <Card style={{ gap: 8 }}>
        <Text style={styles.title}>Quick 1-Tap Exports</Text>
        <View style={styles.chipRow}>
          <Chip
            label="Full CSO (.xlsx)"
            active={false}
            color={colors.primary}
            onPress={() => runExport('quick-full', exportFullWorkbook)}
          />
          <Chip
            label="Opname Sheet (.xlsx)"
            active={false}
            color={colors.in}
            onPress={() => runExport('quick-opname', () => exportSingleSheet('Catalog Opname', 'cso-opname', 'xlsx'))}
          />
          <Chip
            label="Movements (.xlsx)"
            active={false}
            color={colors.primary}
            onPress={() => runExport('quick-moves', () => exportSingleSheet('Movements', 'cso-movements', 'xlsx'))}
          />
          <Chip
            label="Consolidation (.xlsx)"
            active={false}
            color={colors.warn}
            onPress={() => runExport('quick-short', () => exportSingleSheet('Consolidation', 'cso-consolidation', 'xlsx'))}
          />
          <Chip
            label="Customer List (.xlsx)"
            active={false}
            color={colors.transfer}
            onPress={() =>
              runExport('quick-customers', async () => {
                const rows = buildCsoSheets({ ...extractInput, customers }).find((s) => s.name === 'Customer List')?.rows;
                if (!rows?.length) {
                  Alert.alert('Nothing to export', 'No customer records in this range.');
                  return;
                }
                const stamp = formatLocalDate();
                const locSuffix = chosenLocation ? `-${chosenLocation.code}` : '';
                await deliverFile(
                  `customer-list${locSuffix}-${stamp}.xlsx`,
                  writeXlsx(rows, 'Customer List'),
                  XLSX_MIME,
                  'Export Customer List Excel',
                );
              })
            }
          />
        </View>
      </Card>

      <Card style={{ gap: 10 }}>
        <Text style={styles.title}>CSO Data Extract Filter</Text>
        <View style={styles.chipRow}>
          <Chip label="Today" active={preset === 'today'} onPress={() => choosePreset('today')} />
          <Chip label="7 Days" active={preset === '7d'} onPress={() => choosePreset('7d')} />
          <Chip label="30 Days" active={preset === '30d'} onPress={() => choosePreset('30d')} />
          <Chip label="All Time" active={preset === 'all'} onPress={() => choosePreset('all')} />
        </View>
        {preset !== 'all' && (
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              <Field
                label="From (YYYY-MM-DD)"
                value={fromDate}
                onChangeText={(v) => {
                  setPreset('custom');
                  setFromDate(v);
                }}
                placeholder="2026-12-01"
                autoCapitalize="none"
              />
            </View>
            <View style={{ flex: 1 }}>
              <Field
                label="To (YYYY-MM-DD)"
                value={toDate}
                onChangeText={(v) => {
                  setPreset('custom');
                  setToDate(v);
                }}
                placeholder="2026-12-31"
                autoCapitalize="none"
              />
            </View>
          </View>
        )}

        <Text style={styles.label}>Location</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          <Chip label="All Locations" active={!locationId} onPress={() => setLocationId(null)} />
          {locations.map((l) => (
            <Chip
              key={l.id}
              label={l.code}
              active={locationId === l.id}
              onPress={() => setLocationId(locationId === l.id ? null : l.id)}
            />
          ))}
        </ScrollView>

        <Text style={styles.label}>Document Type (for Movements)</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          <Chip label="All Docs" active={!docTypeFilter} onPress={() => setDocTypeFilter(null)} />
          {filterDocTypes.map((dt) => (
            <Chip
              key={dt}
              label={dt}
              active={docTypeFilter === dt}
              onPress={() => setDocTypeFilter(docTypeFilter === dt ? null : dt)}
            />
          ))}
        </ScrollView>

        <Button title="Refresh counts" variant="outline" loading={loading} onPress={load} />
        {(error || bounds.error) && <Text style={{ color: colors.out }}>{error || bounds.error}</Text>}
      </Card>

      <Card style={{ gap: 8, borderColor: colors.primary }}>
        <Text style={styles.title}>Ready for CSO Check</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
          <StatPill label="Movements" value={String(movements.length)} />
          <StatPill label="Stock Rows" value={String(stock.length)} />
          <StatPill
            label="Consolidation"
            value={`${openShortageList.length} open`}
            sub={totalMissing > 0 ? `${formatQty(totalMissing)} missing` : undefined}
            warn={openShortageList.length > 0}
          />
          <StatPill label="Transfers" value={String(transfers.length)} />
          <StatPill label="Daily Journal" value={String(journalRows.length)} />
          <StatPill label="Customers" value={String(customers.length)} />
        </View>
        <View style={styles.chipRow}>
          <Chip
            label={includeJournal ? '✓ Include Daily Journal Tab' : 'Include Daily Journal Tab'}
            active={includeJournal}
            color={colors.primary}
            onPress={() => setIncludeJournal((v) => !v)}
          />
          <Chip
            label={includeCustomers ? '✓ Include Customer List Tab' : 'Include Customer List Tab'}
            active={includeCustomers}
            color={colors.transfer}
            onPress={() => setIncludeCustomers((v) => !v)}
          />
        </View>
        <Button
          title="Extract Full CSO Workbook (.xlsx)"
          onPress={() => runExport('full', exportFullWorkbook)}
          loading={busyKey === 'full'}
          disabled={loading || !!bounds.error || (busyKey !== null && busyKey !== 'full')}
        />
        <Text style={styles.muted}>
          Includes Summary, Stock On Hand, Movements (with DO/TGO/OTC & timestamps), Consolidation, Transfers,
          Opname-ready Catalog{includeJournal ? ', Daily Journal (with Photo Codes & Drive links)' : ''}
          {includeCustomers ? ', and Customer List (OverCam + OverSee)' : ''}.
        </Text>
      </Card>

      <Card style={{ gap: 10 }}>
        <Text style={styles.title}>Single-Sheet Extracts</Text>
        <ExtractRow
          title="Customer List (OverCam + OverSee)"
          subtitle={`${customers.length} extracted customers, containers, plates & job counts`}
          busy={busyKey}
          k="customers"
          onXlsx={() =>
            runExport('customers-x', async () => {
              const rows = buildCsoSheets({ ...extractInput, customers }).find((s) => s.name === 'Customer List')?.rows;
              if (!rows?.length) {
                Alert.alert('Nothing to export', 'No customer records found in this range.');
                return;
              }
              const stamp = formatLocalDate();
              const locSuffix = chosenLocation ? `-${chosenLocation.code}` : '';
              await deliverFile(
                `Customer-List${locSuffix}-${stamp}.xlsx`,
                writeXlsx(rows, 'Customer List'),
                XLSX_MIME,
                'Export Customer List Excel',
              );
            })
          }
          onCsv={() =>
            runExport('customers-c', async () => {
              const rows = buildCsoSheets({ ...extractInput, customers }).find((s) => s.name === 'Customer List')?.rows;
              if (!rows?.length) {
                Alert.alert('Nothing to export', 'No customer records found in this range.');
                return;
              }
              const stamp = formatLocalDate();
              const locSuffix = chosenLocation ? `-${chosenLocation.code}` : '';
              await deliverFile(
                `Customer-List${locSuffix}-${stamp}.csv`,
                buildCsv(rows),
                CSV_MIME,
                'Export Customer List CSV',
              );
            })
          }
        />
        <Button
          title="Open Full Customer Directory Filter"
          variant="outline"
          color={colors.transfer}
          onPress={() => router.push('/customers')}
        />
        <ExtractRow
          title="Daily Journal Report"
          subtitle={`${journalRows.length} entries with Photo Codes & Drive Photo Links`}
          busy={busyKey}
          k="journal"
          onXlsx={() =>
            runExport('journal-x', async () => {
              const rows = buildCsoSheets({ ...extractInput, journalRows }).find((s) => s.name === 'Daily Journal')?.rows;
              if (!rows?.length) {
                Alert.alert('Nothing to export', 'No Daily Journal entries in this range.');
                return;
              }
              const stamp = formatLocalDate();
              const locSuffix = chosenLocation ? `-${chosenLocation.code}` : '';
              await deliverFile(
                `Daily-Journal${locSuffix}-${stamp}.xlsx`,
                writeXlsx(rows, 'Daily Journal'),
                XLSX_MIME,
                'Export Daily Journal Excel',
              );
            })
          }
          onCsv={() =>
            runExport('journal-c', async () => {
              const rows = buildCsoSheets({ ...extractInput, journalRows }).find((s) => s.name === 'Daily Journal')?.rows;
              if (!rows?.length) {
                Alert.alert('Nothing to export', 'No Daily Journal entries in this range.');
                return;
              }
              const stamp = formatLocalDate();
              const locSuffix = chosenLocation ? `-${chosenLocation.code}` : '';
              await deliverFile(
                `Daily-Journal${locSuffix}-${stamp}.csv`,
                buildCsv(rows),
                CSV_MIME,
                'Export Daily Journal CSV',
              );
            })
          }
        />
        <ExtractRow
          title="Movements Ledger"
          subtitle={`${movements.length} moves with Doc Type, Number & Timestamp`}
          busy={busyKey}
          k="moves"
          onXlsx={() => runExport('moves-x', () => exportSingleSheet('Movements', 'cso-movements', 'xlsx'))}
          onCsv={() => runExport('moves-c', () => exportSingleSheet('Movements', 'cso-movements', 'csv'))}
        />
        <ExtractRow
          title="Stock On Hand"
          subtitle={`${stock.length} location stock balances & low-stock alerts`}
          busy={busyKey}
          k="stock"
          onXlsx={() => runExport('stock-x', () => exportSingleSheet('Stock On Hand', 'cso-stock', 'xlsx'))}
          onCsv={() => runExport('stock-c', () => exportSingleSheet('Stock On Hand', 'cso-stock', 'csv'))}
        />
        <ExtractRow
          title="Consolidation (Missing Qty)"
          subtitle={`${shortages.length} records (${openShortageList.length} open)`}
          busy={busyKey}
          k="short"
          onXlsx={() => runExport('short-x', () => exportSingleSheet('Consolidation', 'cso-consolidation', 'xlsx'))}
          onCsv={() => runExport('short-c', () => exportSingleSheet('Consolidation', 'cso-consolidation', 'csv'))}
        />
        <ExtractRow
          title="Stock Opname Catalog Sheet"
          subtitle="Recount quantities in Excel and upload straight back in Import"
          busy={busyKey}
          k="opname"
          onXlsx={() => runExport('opname-x', () => exportSingleSheet('Catalog Opname', 'cso-opname', 'xlsx'))}
          onCsv={() => runExport('opname-c', () => exportSingleSheet('Catalog Opname', 'cso-opname', 'csv'))}
        />
      </Card>
    </KeyboardScrollView>
  );
}

function StatPill({ label, value, sub, warn }: { label: string; value: string; sub?: string; warn?: boolean }) {
  return (
    <View
      style={{
        minWidth: 120,
        flexGrow: 1,
        backgroundColor: warn ? colors.warnBg : colors.bg,
        borderColor: warn ? colors.warn : colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: 10,
        gap: 2,
      }}
    >
      <Text style={styles.muted}>{label}</Text>
      <Text style={{ fontSize: fs(17), fontWeight: '800', color: warn ? colors.out : colors.text }}>{value}</Text>
      {sub ? <Text style={{ fontSize: fs(12), fontWeight: '700', color: colors.warn }}>{sub}</Text> : null}
    </View>
  );
}

function ExtractRow({
  title,
  subtitle,
  k,
  busy,
  onXlsx,
  onCsv,
}: {
  title: string;
  subtitle: string;
  k: string;
  busy: string | null;
  onXlsx: () => void;
  onCsv: () => void;
}) {
  const disabled = busy !== null;
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 10, gap: 6 }}>
      <Text style={{ color: colors.text, fontWeight: '700', fontSize: fs(15) }}>{title}</Text>
      <Text style={styles.muted}>{subtitle}</Text>
      <View style={styles.row}>
        <Button
          title="Excel (.xlsx)"
          variant="outline"
          style={{ flex: 1 }}
          loading={busy === `${k}-x`}
          disabled={disabled}
          onPress={onXlsx}
        />
        <Button
          title="CSV (.csv)"
          variant="outline"
          style={{ flex: 1 }}
          loading={busy === `${k}-c`}
          disabled={disabled}
          onPress={onCsv}
        />
      </View>
    </View>
  );
}
