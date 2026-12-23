import * as DocumentPicker from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import { router } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { useEffect, useMemo, useState } from 'react';
import { Alert, FlatList, Image, Platform, Switch, TextInput, View } from 'react-native';
import { KeyboardView } from '../components/KeyboardView';
import { LocationPicker } from '../components/LocationPicker';
import { Button, Card, Chip, Field, styles, Text } from '../components/ui';
import {
  formatQty,
  importAdjustments,
  importItems,
  listLocations,
  listMyStock,
  listProducts,
  type ImportAdjustmentRow,
} from '../lib/api';
import { useLocationAccess } from '../lib/auth';
import { formatLocalDate } from '../lib/docTime';
import { defaultGradeTerm } from '../lib/grades';
import { readPickedImageAsset } from '../lib/imageRead';
import {
  checkAdjustments,
  checkImport,
  OPNAME_TEMPLATE_EXAMPLE,
  OPNAME_TEMPLATE_HEADER,
  parsePhotoLinesToSheet,
  TEMPLATE_EXAMPLE,
  TEMPLATE_HEADER,
  type AdjustCheck,
  type AdjustStatus,
  type ImportCheck,
  type ImportStatus,
} from '../lib/itemImport';
import { cached, cacheSet, useOnline } from '../lib/offline';
import { useRecognition } from '../lib/recognition';
import { colors, themed } from '../lib/theme';
import type { Location, Product } from '../lib/types';
import { readCsv, readXlsx, writeXlsx } from '../lib/xlsx';

const STATUS = themed<Record<ImportStatus, { label: string; color: string }>>(() => ({
  new: { label: 'New', color: colors.in },
  exists: { label: 'Already in the app', color: colors.muted },
  repeat: { label: 'Repeated in the file', color: colors.muted },
  problem: { label: 'Not understood', color: colors.out },
}));

const ADJ_STATUS = themed<Record<AdjustStatus, { label: string; color: string }>>(() => ({
  adjust: { label: 'Will adjust', color: colors.in },
  same: { label: 'Unchanged', color: colors.muted },
  not_found: { label: 'Not in catalog', color: colors.warn },
  repeat: { label: 'Duplicate row', color: colors.muted },
  problem: { label: 'Problem', color: colors.out },
}));

async function fileBytes(asset: DocumentPicker.DocumentPickerAsset): Promise<Uint8Array> {
  if (Platform.OS === 'web') return new Uint8Array(await (await fetch(asset.uri)).arrayBuffer());
  return new File(asset.uri).bytes();
}

/**
 * Team Leader / Oversee:
 * - Add many items at once from an Excel file (without auto-creating typo terms unless opted in)
 * - Adjust real-time counted stock (Stock Opname) WITHOUT creating duplicate items
 */
export default function ImportScreen() {
  const online = useOnline();
  const canUseLoc = useLocationAccess();
  const { dict, data, reload } = useRecognition();
  const standardTerm = defaultGradeTerm(data.terms, data.defaultGradeId);
  const standardName = standardTerm?.name ?? null;

  const [mode, setMode] = useState<'new' | 'adjust'>('new');
  const [allowNewTerms, setAllowNewTerms] = useState(false);
  const [products, setProducts] = useState<Product[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [defaultLocId, setDefaultLocId] = useState<string | null>(null);
  const [stockByKey, setStockByKey] = useState<Map<string, number>>(new Map());
  const [opnameNote, setOpnameNote] = useState('Stock Opname');

  const [fileName, setFileName] = useState<string | null>(null);
  const [sheet, setSheet] = useState<string[][] | null>(null);
  const [photoPreview, setPhotoPreview] = useState<{ uri: string; name: string; ocrAvailable: boolean } | null>(null);
  const [photoText, setPhotoText] = useState('');
  const [showNew, setShowNew] = useState<ImportStatus | 'all'>('all');
  const [showAdj, setShowAdj] = useState<AdjustStatus | 'all'>('all');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    let stop = false;
    Promise.all([
      cached('products', listProducts).then((r) => r.value).catch(() => [] as Product[]),
      listLocations().catch(() => [] as Location[]),
      listMyStock().catch(() => []),
    ]).then(([freshProds, locs, myStock]) => {
      if (stop) return;
      setProducts(freshProds);
      const accessible = locs.filter((l) => canUseLoc(l.id));
      setLocations(accessible);
      setDefaultLocId((prev) => accessible.find((l) => l.id === prev)?.id ?? accessible[0]?.id ?? null);
      const map = new Map<string, number>();
      for (const s of myStock) map.set(`${s.location_id}|${s.product_id}`, s.qty);
      setStockByKey(map);
    });
    return () => {
      stop = true;
    };
  }, [canUseLoc]);

  async function refreshCatalogAndStock() {
    const [freshProds, locs, myStock] = await Promise.all([
      cached('products', listProducts).then((r) => r.value).catch(() => [] as Product[]),
      listLocations().catch(() => [] as Location[]),
      listMyStock().catch(() => []),
    ]);
    setProducts(freshProds);
    const accessible = locs.filter((l) => canUseLoc(l.id));
    setLocations(accessible);
    setDefaultLocId((prev) => accessible.find((l) => l.id === prev)?.id ?? accessible[0]?.id ?? null);
    const map = new Map<string, number>();
    for (const s of myStock) map.set(`${s.location_id}|${s.product_id}`, s.qty);
    setStockByKey(map);
  }

  const places = useMemo(
    () => locations.map((l) => ({ id: l.id, code: l.code, name: l.name, aliases: l.aliases })),
    [locations],
  );
  const defaultLoc = useMemo(() => places.find((p) => p.id === defaultLocId) ?? null, [places, defaultLocId]);

  const importCheck: ImportCheck | null = useMemo(
    () => (mode === 'new' && sheet ? checkImport(sheet, dict, products, standardName, places) : null),
    [mode, sheet, dict, products, standardName, places],
  );
  const adjustCheck: AdjustCheck | null = useMemo(
    () =>
      mode === 'adjust' && sheet
        ? checkAdjustments(sheet, dict, products, {
            standardGrade: standardName,
            standardGradeId: standardTerm?.id ?? null,
            places,
            defaultLocation: defaultLoc,
            stockByKey,
            defaultNote: opnameNote.trim() || 'Stock Opname',
          })
        : null,
    [mode, sheet, dict, products, standardName, standardTerm?.id, places, defaultLoc, stockByKey, opnameNote],
  );

  const importCounts = useMemo(() => {
    const c: Record<ImportStatus, number> = { new: 0, exists: 0, repeat: 0, problem: 0 };
    importCheck?.rows.forEach((r) => c[r.status]++);
    return c;
  }, [importCheck]);

  const adjustCounts = useMemo(() => {
    const c: Record<AdjustStatus, number> = { adjust: 0, same: 0, not_found: 0, repeat: 0, problem: 0 };
    adjustCheck?.rows.forEach((r) => c[r.status]++);
    return c;
  }, [adjustCheck]);

  const shownNewRows = importCheck?.rows.filter((r) => showNew === 'all' || r.status === showNew) ?? [];
  const shownAdjRows = adjustCheck?.rows.filter((r) => showAdj === 'all' || r.status === showAdj) ?? [];

  async function pick(kind: 'any' | 'photo' = 'any') {
    setDone(null);
    try {
      const mimeTypes =
        kind === 'photo'
          ? ['image/png', 'image/jpeg', 'image/webp', 'image/*']
          : [
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              'text/csv',
              'text/comma-separated-values',
              'image/png',
              'image/jpeg',
              'image/webp',
              'image/*',
              '*/*',
            ];
      const res = await DocumentPicker.getDocumentAsync({
        type: mimeTypes,
        copyToCacheDirectory: true,
      });
      if (res.canceled || !res.assets?.[0]) return;
      const asset = res.assets[0];
      setBusy(true);

      const isImage =
        kind === 'photo' ||
        /\.(png|jpe?g|webp|heic|bmp)$/i.test(asset.name || '') ||
        Boolean(asset.mimeType?.startsWith('image/'));

      if (isImage) {
        const picked = await readPickedImageAsset(asset);
        await reload();
        const freshProds = await listProducts().catch(() => products);
        cacheSet('products', freshProds);
        setProducts(freshProds);

        const extractedLines = picked.barcodes.length
          ? [...picked.barcodes, ...picked.textBlocks.filter((t) => !picked.barcodes.includes(t))]
          : picked.textBlocks;
        const text = extractedLines.join('\n');
        setPhotoPreview({ uri: picked.uri, name: picked.name, ocrAvailable: picked.ocrAvailable });
        setPhotoText(text);
        setFileName(picked.name);
        setSheet(text.trim() ? parsePhotoLinesToSheet(text, mode) : null);
        setShowNew('all');
        setShowAdj('all');
        return;
      }

      setPhotoPreview(null);
      setPhotoText('');
      const bytes = await fileBytes(asset);
      const isCsv = /\.csv$/i.test(asset.name) || asset.mimeType?.includes('csv');
      const rowsRead = isCsv ? readCsv(new TextDecoder().decode(bytes)) : readXlsx(bytes);
      await reload();
      const freshProds = await listProducts().catch(() => products);
      cacheSet('products', freshProds);
      setProducts(freshProds);
      setFileName(asset.name);
      setSheet(rowsRead);
      setShowNew('all');
      setShowAdj('all');
    } catch (e) {
      Alert.alert('Could not read the file', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function shareOrDownloadXlsx(fname: string, bytes: Uint8Array, dialogTitle: string) {
    if (Platform.OS === 'web') {
      const blob = new Blob([bytes as BlobPart], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fname;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return;
    }
    const file = new File(Paths.cache, fname);
    file.create({ overwrite: true });
    await file.write(bytes);
    await Sharing.shareAsync(file.uri, {
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      dialogTitle,
    });
  }

  async function downloadTemplate() {
    try {
      const dataRows = mode === 'adjust' ? [OPNAME_TEMPLATE_HEADER, OPNAME_TEMPLATE_EXAMPLE] : [TEMPLATE_HEADER, TEMPLATE_EXAMPLE];
      const fname = mode === 'adjust' ? 'stock-opname-template.xlsx' : 'item-import-template.xlsx';
      const bytes = writeXlsx(dataRows, mode === 'adjust' ? 'Stock Opname' : 'Items', {
        numericCols: mode === 'adjust' ? [6, 7] : [13, 14, 16],
      });
      await shareOrDownloadXlsx(fname, bytes, mode === 'adjust' ? 'Stock opname template' : 'Item import template');
    } catch (e) {
      Alert.alert('Could not make the template', (e as Error).message);
    }
  }

  async function downloadOpnameCurrentStock() {
    try {
      const active = [...products.filter((p) => p.is_active)].sort((a, b) => a.name.localeCompare(b.name));
      const locCode = defaultLoc?.code || defaultLoc?.name || '';
      const termName = (id: string) => dict.termById.get(id)?.name ?? '';
      const rows = active.map((p) => {
        const qty = defaultLoc ? (stockByKey.get(`${defaultLoc.id}|${p.id}`) ?? 0) : 0;
        const labels = (p.label_ids ?? []).map(termName).filter(Boolean);
        return [
          p.barcode || '',
          p.name,
          labels[0] ?? '',
          labels[1] ?? '',
          labels[2] ?? '',
          p.unit,
          p.weight_kg != null ? String(p.weight_kg) : '',
          String(qty),
          locCode,
          '',
        ];
      });
      const safeLoc = (defaultLoc?.code || 'stock').replace(/[^a-zA-Z0-9_-]+/g, '-');
      const fname = `stock-opname-${safeLoc}-${formatLocalDate()}.xlsx`;
      const bytes = writeXlsx(
        [OPNAME_TEMPLATE_HEADER, ...(rows.length ? rows : [OPNAME_TEMPLATE_EXAMPLE])],
        'Stock Opname',
        { numericCols: [6, 7] },
      );
      await shareOrDownloadXlsx(fname, bytes, 'Current Stock Opname Sheet');
    } catch (e) {
      Alert.alert('Could not export current stock sheet', (e as Error).message);
    }
  }

  async function saveNewItems() {
    if (!importCheck) return;
    if (importCheck.newEntries.length > 0 && !allowNewTerms) {
      Alert.alert(
        'Missing terms in Recognition Table',
        `Enable "Add missing terms" or add ${importCheck.newEntries.slice(0, 5).join(', ')} to the Recognition Table first.`,
      );
      return;
    }
    const items = importCheck.rows.filter((r) => r.status === 'new' && r.item).map((r) => r.item!);
    if (!items.length) return;
    setBusy(true);
    try {
      let added = 0;
      let skipped = 0;
      let lists = 0;
      let stocked = 0;
      for (let i = 0; i < items.length; i += 500) {
        const r = await importItems(items.slice(i, i + 500), allowNewTerms);
        added += r.added;
        skipped += r.skipped;
        lists += r.new_list_entries;
        stocked += r.stocked ?? 0;
      }
      const fresh = await listProducts();
      cacheSet('products', fresh);
      setProducts(fresh);
      await reload();
      setSheet(null);
      setPhotoPreview(null);
      setPhotoText('');
      setDone(
        `Added ${added} item${added === 1 ? '' : 's'}` +
          (stocked ? `, opening stock on ${stocked}` : '') +
          (skipped ? `, ${skipped} already existed` : '') +
          (lists ? `, ${lists} new Recognition Table entr${lists === 1 ? 'y' : 'ies'}` : '') +
          '.',
      );
    } catch (e) {
      Alert.alert('Import failed', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveAdjustments() {
    if (!adjustCheck) return;
    if (Platform.OS === 'web' && !opnameNote.trim()) {
      Alert.alert('Opname note required', 'Enter an adjustment note (auto-tagged "Updated with WEB (ADJUST)").');
      return;
    }
    const payloads = adjustCheck.rows
      .filter((r) => r.status === 'adjust' && r.payload)
      .map((r) => r.payload as ImportAdjustmentRow);
    if (!payloads.length) return;
    setBusy(true);
    try {
      let adjusted = 0;
      let unchanged = 0;
      let notFound = 0;
      for (let i = 0; i < payloads.length; i += 500) {
        const res = await importAdjustments(payloads.slice(i, i + 500), opnameNote.trim() || 'Stock Opname');
        adjusted += res.adjusted;
        unchanged += res.unchanged;
        notFound += res.not_found;
      }
      await refreshCatalogAndStock();
      setSheet(null);
      setPhotoPreview(null);
      setPhotoText('');
      const clientUnchanged = adjustCounts.same;
      const totalUnchanged = unchanged + clientUnchanged;
      setDone(
        `Stock opname saved: ${adjusted} adjusted` +
          (totalUnchanged ? `, ${totalUnchanged} already matched` : '') +
          (notFound ? `, ${notFound} not found` : '') +
          '. Zero duplicate items created.',
      );
    } catch (e) {
      Alert.alert('Adjustment failed', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const missingTermsBlocked = mode === 'new' && (importCheck?.newEntries.length ?? 0) > 0 && !allowNewTerms;

  return (
    <KeyboardView style={styles.screen}>
    <FlatList
      style={{ flex: 1 }}
      contentContainerStyle={[styles.pad, { paddingBottom: 40 }]}
      keyboardShouldPersistTaps="handled"
      data={(mode === 'new' ? shownNewRows : shownAdjRows) as any[]}
      keyExtractor={(r) => String(r.row)}
      initialNumToRender={30}
      ListHeaderComponent={
        <View style={{ gap: 12 }}>
          <View style={styles.row}>
            <Chip label="Import Data" active color={colors.primary} onPress={() => {}} />
            <Chip
              label="Export / Extract CSO →"
              active={false}
              color={colors.primary}
              onPress={() => router.replace('/export')}
            />
          </View>
          <View style={styles.chipRow}>
            <Chip
              label="Add New Items"
              active={mode === 'new'}
              color={colors.in}
              onPress={() => {
                setMode('new');
                setDone(null);
                if (photoPreview) {
                  setSheet(photoText.trim() ? parsePhotoLinesToSheet(photoText, 'new') : null);
                }
              }}
            />
            <Chip
              label="Stock Opname / Adjust"
              active={mode === 'adjust'}
              color={colors.primary}
              onPress={() => {
                setMode('adjust');
                setDone(null);
                if (photoPreview) {
                  setSheet(photoText.trim() ? parsePhotoLinesToSheet(photoText, 'adjust') : null);
                }
              }}
            />
          </View>

          {mode === 'new' ? (
            <Card>
              <Text style={styles.title}>Add new catalog items</Text>
              <Text style={{ color: colors.text }}>
                1. Pick an Excel/CSV sheet OR a PNG/JPG photo of your item list (one per line/row, split with the Recognition
                Table).
              </Text>
              <Text style={{ color: colors.text }}>
                2. Or use the template: Category · Grade · Label 1-3 · Size 1-5 · Brand · Mark · Unit · Weight / Unit (KG) ·
                Min stock · Code · Qty · Location · Remark. Blank grade uses the standard grade ({standardName ?? 'B'}).
              </Text>
              <Text style={styles.muted}>To update real-time stock counts on existing items, switch to Stock Opname / Adjust.</Text>
              {Platform.OS === 'web' && (
                <Text style={{ color: colors.primary, fontWeight: '600' }}>
                  Paper-Only Web · Does not consume mobile device slot · Opening stock auto-tags &quot;Updated with WEB (INPUT)&quot;.
                </Text>
              )}
            </Card>
          ) : (
            <Card style={{ gap: 10 }}>
              <Text style={styles.title}>Stock Opname / Adjust real-time stock</Text>
              <Text style={{ color: colors.text }}>
                Matches rows from Excel/CSV or PNG/JPG photo to existing items ONLY by Code/Barcode, Item Name, or Parts —
                zero duplicates will ever be created. Columns: Code · Name · Qty · Location (optional) · Note (optional).
              </Text>
              {Platform.OS === 'web' && (
                <Text style={{ color: colors.primary, fontWeight: '600' }}>
                  Paper-Only Web · Does not consume mobile device slot · Stock adjustments auto-tag &quot;Updated with WEB (ADJUST)&quot;.
                </Text>
              )}
              {locations.length > 0 && (
                <>
                  <Text style={styles.label}>Default location (when row Location is blank)</Text>
                  <LocationPicker locations={locations} value={defaultLocId} onChange={setDefaultLocId} />
                </>
              )}
              <Field
                label={Platform.OS === 'web' ? 'Opname / Adjustment note (required on Web)' : 'Opname note'}
                value={opnameNote}
                onChangeText={setOpnameNote}
                maxLength={120}
                placeholder="Stock Opname"
              />
            </Card>
          )}

          <View style={[styles.row, { flexWrap: 'wrap' }]}>
            <Button
              title="Pick Excel / CSV"
              style={{ flex: 1 }}
              onPress={() => pick('any')}
              loading={busy && !sheet}
            />
            <Button
              title="Pick PNG / Photo"
              variant="outline"
              onPress={() => pick('photo')}
              disabled={busy}
            />
            <Button
              title={mode === 'adjust' ? 'Opname template' : 'Template'}
              variant="outline"
              onPress={downloadTemplate}
            />
            {mode === 'adjust' && (
              <Button
                title="Current Stock (.xlsx)"
                variant="outline"
                color={colors.adjust}
                onPress={downloadOpnameCurrentStock}
              />
            )}
          </View>

          {photoPreview && (
            <Card style={{ gap: 8 }}>
              <View style={[styles.row, { alignItems: 'center', gap: 10 }]}>
                <Image
                  source={{ uri: photoPreview.uri }}
                  style={{ width: 68, height: 68, borderRadius: 8, backgroundColor: colors.bg }}
                  resizeMode="cover"
                />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: colors.text, fontWeight: '700' }} numberOfLines={1}>
                    Photo: {photoPreview.name}
                  </Text>
                  <Text style={styles.muted}>
                    {photoPreview.ocrAvailable
                      ? 'Lines read from photo (1 item per line). Edit text or quantities anytime.'
                      : mode === 'adjust'
                        ? 'Type each line from photo as: Item Name = Qty (e.g. PLAT BESI SS400 15MMX4X8 KP NS = 12)'
                        : 'Type 1 item name per line from this photo below.'}
                  </Text>
                </View>
              </View>
              <Text style={styles.label}>Lines Read from Photo (1 item per line)</Text>
              <TextInput
                style={[styles.input, { minHeight: 96, textAlignVertical: 'top' }]}
                multiline
                placeholder={
                  mode === 'adjust'
                    ? 'PLAT BESI SS400 15MMX4X8 KP NS = 12\nPIPA HITAM 2" X 6M = 8'
                    : 'PLAT BESI SS400 15MMX4X8 KP NS\nPIPA HITAM 2" X 6M'
                }
                placeholderTextColor={colors.muted}
                value={photoText}
                onChangeText={(txt) => {
                  setPhotoText(txt);
                  setSheet(txt.trim() ? parsePhotoLinesToSheet(txt, mode) : null);
                }}
                autoCapitalize="characters"
              />
              <View style={styles.row}>
                <Button
                  title="Refresh Recognition"
                  style={{ flex: 1 }}
                  variant="outline"
                  onPress={() => {
                    reload();
                    setSheet(photoText.trim() ? parsePhotoLinesToSheet(photoText, mode) : null);
                  }}
                />
                <Button
                  title="Clear photo"
                  variant="outline"
                  onPress={() => {
                    setPhotoPreview(null);
                    setPhotoText('');
                    setSheet(null);
                    setFileName(null);
                  }}
                />
              </View>
            </Card>
          )}

          {done && (
            <Card style={{ borderColor: colors.in }}>
              <Text style={{ color: colors.in, fontWeight: '700' }}>{done}</Text>
              <Button title="Done" variant="outline" onPress={() => router.back()} />
            </Card>
          )}

          {mode === 'new' && importCheck && (
            <>
              <Text style={styles.title}>
                {fileName} · {importCheck.layout === 'template' ? 'template' : 'item names'}
              </Text>
              <View style={styles.chipRow}>
                <Chip label={`All ${importCheck.rows.length}`} active={showNew === 'all'} onPress={() => setShowNew('all')} />
                {(Object.keys(STATUS) as ImportStatus[]).map((s) =>
                  importCounts[s] ? (
                    <Chip
                      key={s}
                      label={`${STATUS[s].label} ${importCounts[s]}`}
                      active={showNew === s}
                      color={STATUS[s].color}
                      onPress={() => setShowNew(s)}
                    />
                  ) : null,
                )}
              </View>
              {importCheck.newEntries.length > 0 && (
                <Card style={{ gap: 8, borderColor: allowNewTerms ? colors.border : colors.warn }}>
                  <Text style={{ color: allowNewTerms ? colors.text : colors.warn, fontWeight: '700' }}>
                    {allowNewTerms
                      ? 'Will create missing terms in Recognition Table:'
                      : 'Blocked to prevent duplicate/typo categories & terms:'}{' '}
                    {importCheck.newEntries.join(', ')}
                  </Text>
                  <View style={[styles.row, { justifyContent: 'space-between' }]}>
                    <Text style={[styles.muted, { flex: 1 }]}>Add missing terms automatically during import</Text>
                    <Switch value={allowNewTerms} onValueChange={setAllowNewTerms} />
                  </View>
                </Card>
              )}
              {importCounts.problem > 0 && (
                <Text style={{ color: colors.out }}>
                  Rows not understood are skipped. Add missing words to the Recognition Table or fix the file.
                </Text>
              )}
              {!online && <Text style={{ color: colors.out }}>Importing needs internet.</Text>}
              <Button
                title={
                  missingTermsBlocked
                    ? 'Review missing Recognition terms above'
                    : importCounts.new
                      ? `Import ${importCounts.new} new item${importCounts.new === 1 ? '' : 's'}`
                      : 'Nothing new to import'
                }
                onPress={saveNewItems}
                loading={busy}
                disabled={!importCounts.new || !online || missingTermsBlocked}
              />
            </>
          )}

          {mode === 'adjust' && adjustCheck && (
            <>
              <Text style={styles.title}>
                {fileName} · Stock Opname ({adjustCheck.layout})
              </Text>
              <View style={styles.chipRow}>
                <Chip
                  label={`All ${adjustCheck.rows.length}`}
                  active={showAdj === 'all'}
                  onPress={() => setShowAdj('all')}
                />
                {(Object.keys(ADJ_STATUS) as AdjustStatus[]).map((s) =>
                  adjustCounts[s] ? (
                    <Chip
                      key={s}
                      label={`${ADJ_STATUS[s].label} ${adjustCounts[s]}`}
                      active={showAdj === s}
                      color={ADJ_STATUS[s].color}
                      onPress={() => setShowAdj(s)}
                    />
                  ) : null,
                )}
              </View>
              {adjustCounts.not_found > 0 && (
                <Text style={{ color: colors.warn }}>
                  {adjustCounts.not_found} row{adjustCounts.not_found === 1 ? '' : 's'} not matched in catalog — skipped
                  without creating duplicates.
                </Text>
              )}
              {!online && <Text style={{ color: colors.out }}>Stock adjustments need internet.</Text>}
              <Button
                title={
                  adjustCounts.adjust
                    ? `Apply ${adjustCounts.adjust} stock adjustment${adjustCounts.adjust === 1 ? '' : 's'}`
                    : 'Nothing to adjust'
                }
                onPress={saveAdjustments}
                loading={busy}
                disabled={!adjustCounts.adjust || !online}
              />
            </>
          )}
        </View>
      }
      renderItem={({ item }) => {
        if (mode === 'new') {
          const r = item as ImportCheck['rows'][number];
          return (
            <View style={[styles.card, { borderLeftWidth: 5, borderLeftColor: STATUS[r.status].color }]}>
              <Text style={styles.muted}>
                Row {r.row} · {STATUS[r.status].label}
                {r.item ? ` · ${r.item.unit}` : ''}
                {r.item?.weight_kg != null ? ` · ${r.item.weight_kg} kg/unit` : ''}
                {r.item?.qty ? ` · opening ${r.item.qty}${r.item.location ? ` at ${r.item.location}` : ' at warehouse'}` : ''}
              </Text>
              <Text style={styles.title}>{r.name ?? r.source}</Text>
              {r.item?.remark ? <Text style={styles.muted}>Remark: {r.item.remark}</Text> : null}
              {r.name && r.name !== r.source && <Text style={styles.muted}>From: {r.source}</Text>}
              {r.problem && <Text style={{ color: r.status === 'problem' ? colors.out : colors.muted }}>{r.problem}</Text>}
            </View>
          );
        }
        const a = item as AdjustCheck['rows'][number];
        return (
          <View style={[styles.card, { borderLeftWidth: 5, borderLeftColor: ADJ_STATUS[a.status].color }]}>
            <Text style={styles.muted}>
              Row {a.row} · {ADJ_STATUS[a.status].label}
              {a.locationCode ? ` · ${a.locationCode}` : ''}
              {a.barcode ? ` · ${a.barcode}` : ''}
            </Text>
            <Text style={styles.title}>{a.productName ?? a.source}</Text>
            {a.qty != null && a.unit && (
              <Text style={{ color: colors.text, fontWeight: '700' }}>
                {a.currentQty != null
                  ? `${formatQty(a.currentQty)} → ${formatQty(a.qty)} ${a.unit}`
                  : `Set to ${formatQty(a.qty)} ${a.unit}`}
              </Text>
            )}
            {a.productName && a.productName !== a.source && <Text style={styles.muted}>From: {a.source}</Text>}
            {a.problem && (
              <Text style={{ color: a.status === 'problem' ? colors.out : a.status === 'not_found' ? colors.warn : colors.muted }}>
                {a.problem}
              </Text>
            )}
          </View>
        );
      }}
    />
    </KeyboardView>
  );
}
