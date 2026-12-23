import * as DocumentPicker from 'expo-document-picker';
import { type ComponentRef, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Switch, TextInput, View } from 'react-native';
import { LocationPicker } from '../LocationPicker';
import { Button, Card, Chip, styles, Text } from '../ui';
import {
  bulkUpdateProducts,
  bulkUpsertRecognition,
  formatQty,
  importAdjustments,
  importItems,
} from '../../lib/api';
import { buildCsoWorkbook } from '../../lib/csoExport';
import { formatLocalDate } from '../../lib/docTime';
import { readPickedAssetBytes, saveAndShareBytes, XLSX_MIME } from '../../lib/fileDownload';
import { defaultGradeTerm } from '../../lib/grades';
import {
  checkAdjustments,
  checkImport,
  TEMPLATE_EXAMPLE,
  TEMPLATE_HEADER,
} from '../../lib/itemImport';
import type { Dictionary } from '../../lib/recognize';
import type { RecognitionData } from '../../lib/recognition';
import { colors, fs } from '../../lib/theme';
import type {
  DailyJournalRow,
  ExtractedCustomerRow,
  Location,
  MovementRow,
  Product,
  StockRow,
  StockShortageRow,
  Transfer,
} from '../../lib/types';
import {
  buildEditableCatalogWorkbook,
  buildOpnameTemplateWorkbook,
  buildRecognitionWorkbook,
  buildUpdateTemplateWorkbook,
  parseGuidedCatalogUpdates,
  parseGuidedRecognitionImport,
  parseTabularText,
} from '../../lib/webEditor';
import { readCsv, readXlsx, writeXlsx } from '../../lib/xlsx';

export type GuidedAction =
  | 'update_catalog'
  | 'add_items'
  | 'stock_opname'
  | 'update_recognition'
  | 'export_reports';

type PreviewBadge = 'Update' | 'New' | 'No Change' | 'Exceeds 3 Labels' | 'Not Found / Fix' | 'Problem';

type PreviewRowItem = {
  key: string;
  rowNum: number;
  badge: PreviewBadge;
  color: string;
  title: string;
  before: string;
  after: string;
  detail?: string;
};

const BADGE_ORDER: PreviewBadge[] = [
  'Update',
  'New',
  'No Change',
  'Exceeds 3 Labels',
  'Not Found / Fix',
  'Problem',
];

export function GuidedImportExportHub({
  teamName,
  products,
  stock,
  stockByProductId,
  stockByLocProd,
  locations,
  movements,
  shortages,
  transfers,
  journalRows,
  customers,
  data,
  dict,
  action,
  onActionChange,
  step,
  onStepChange,
  focusPasteNonce,
  pickFileNonce,
  onAfterApply,
  onBanner,
}: {
  teamName: string;
  products: Product[];
  stock: StockRow[];
  stockByProductId: Map<string, number>;
  stockByLocProd: Map<string, StockRow>;
  locations: Location[];
  movements: MovementRow[];
  shortages: StockShortageRow[];
  transfers: Transfer[];
  journalRows: DailyJournalRow[];
  customers: ExtractedCustomerRow[];
  data: RecognitionData;
  dict: Dictionary;
  action: GuidedAction;
  onActionChange: (next: GuidedAction) => void;
  step: 1 | 2 | 3 | 4;
  onStepChange: (next: 1 | 2 | 3 | 4) => void;
  focusPasteNonce?: number;
  pickFileNonce?: number;
  onAfterApply: () => Promise<void>;
  onBanner: (b: { ok: boolean; text: string } | null) => void;
}) {
  const setAction = onActionChange;
  const setStep = onStepChange;

  const [sourceName, setSourceName] = useState<string | null>(null);
  const [sheet, setSheet] = useState<string[][] | null>(null);
  const [pasteText, setPasteText] = useState('');
  const [badgeFilter, setBadgeFilter] = useState<PreviewBadge | 'all'>('all');
  const [allowNewTerms, setAllowNewTerms] = useState(false);

  const activeLocs = useMemo(() => locations.filter((l) => l.is_active), [locations]);
  const [defaultLocId, setDefaultLocId] = useState<string | null>(null);
  const effectiveDefaultLocId = defaultLocId ?? activeLocs[0]?.id ?? null;
  const [opnameNote, setOpnameNote] = useState('Stock Opname');

  const [busy, setBusy] = useState(false);
  const [resultMsg, setResultMsg] = useState<string | null>(null);
  const pasteInputRef = useRef<ComponentRef<typeof TextInput> | null>(null);
  const dropZoneRef = useRef<ComponentRef<typeof View> | null>(null);

  const standardTerm = defaultGradeTerm(data.terms, data.defaultGradeId);
  const standardName = standardTerm?.name ?? null;

  useEffect(() => {
    if (!focusPasteNonce) return;
    const t = setTimeout(() => pasteInputRef.current?.focus(), 80);
    return () => clearTimeout(t);
  }, [focusPasteNonce]);

  useEffect(() => {
    if (!pickFileNonce) return;
    const t = setTimeout(() => {
      void handlePickFile();
    }, 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickFileNonce]);

  async function processUploadedBytes(name: string, bytes: Uint8Array) {
    const isCsv = /\.csv$/i.test(name);
    const parsed = isCsv ? readCsv(new TextDecoder().decode(bytes)) : readXlsx(bytes);
    if (!parsed.length) {
      onBanner({ ok: false, text: `The file "${name}" appears empty.` });
      return;
    }
    setSourceName(name);
    setSheet(parsed);
    setBadgeFilter('all');
    setResultMsg(null);
    setStep(3);
  }

  // Native DOM drag-and-drop support on Desktop Web browsers
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const node = dropZoneRef.current as unknown as HTMLElement | null;
    if (!node || typeof node.addEventListener !== 'function') return;

    const onDragOver = (ev: DragEvent) => {
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    };
    const onDrop = (ev: DragEvent) => {
      ev.preventDefault();
      const file = ev.dataTransfer?.files?.[0];
      if (!file) return;
      if (!/\.(xlsx|csv)$/i.test(file.name)) {
        onBanner({ ok: false, text: 'Please drop an .xlsx or .csv spreadsheet file.' });
        return;
      }
      file
        .arrayBuffer()
        .then((buf) => processUploadedBytes(file.name, new Uint8Array(buf)))
        .catch((e) => onBanner({ ok: false, text: (e as Error).message }));
    };

    node.addEventListener('dragover', onDragOver);
    node.addEventListener('drop', onDrop);
    return () => {
      node.removeEventListener('dragover', onDragOver);
      node.removeEventListener('drop', onDrop);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  async function handlePickFile() {
    try {
      const res = await DocumentPicker.getDocumentAsync({
        type: [
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'text/csv',
          'text/comma-separated-values',
          '*/*',
        ],
        copyToCacheDirectory: true,
      });
      if (res.canceled || !res.assets?.[0]) return;
      const asset = res.assets[0];
      const bytes = await readPickedAssetBytes(asset);
      await processUploadedBytes(asset.name, bytes);
    } catch (e) {
      onBanner({ ok: false, text: (e as Error).message });
    }
  }

  function handleParsePaste() {
    const parsed = parseTabularText(pasteText);
    if (parsed.length < 2) {
      onBanner({ ok: false, text: 'Paste header row + at least 1 data row from Excel or Google Sheets.' });
      return;
    }
    setSourceName('Pasted from Excel / Sheets');
    setSheet(parsed);
    setBadgeFilter('all');
    setResultMsg(null);
    setStep(3);
  }

  // Templates & Readable Exports
  async function downloadActionTemplate(prefill: boolean) {
    const stamp = formatLocalDate();
    if (action === 'update_catalog') {
      const bytes = buildUpdateTemplateWorkbook(products, stockByProductId, dict, prefill);
      await saveAndShareBytes(
        prefill ? `catalog-prefilled-${stamp}.xlsx` : 'catalog-update-template.xlsx',
        bytes,
        XLSX_MIME,
      );
      return;
    }
    if (action === 'add_items') {
      const bytes = writeXlsx([TEMPLATE_HEADER, TEMPLATE_EXAMPLE], 'Items', { numericCols: [13, 14, 16] });
      await saveAndShareBytes('add-new-items-template.xlsx', bytes, XLSX_MIME);
      return;
    }
    if (action === 'stock_opname') {
      const bytes = buildOpnameTemplateWorkbook(products, stock, locations, dict, {
        prefill,
        locationId: effectiveDefaultLocId,
      });
      await saveAndShareBytes(
        prefill ? `stock-opname-prefilled-${stamp}.xlsx` : 'stock-opname-template.xlsx',
        bytes,
        XLSX_MIME,
      );
      return;
    }
    if (action === 'update_recognition') {
      const bytes = buildRecognitionWorkbook(data, products);
      await saveAndShareBytes(`table-recognition-${stamp}.xlsx`, bytes, XLSX_MIME);
    }
  }

  async function downloadReport(kind: 'catalog' | 'recognition' | 'cso') {
    const stamp = formatLocalDate();
    if (kind === 'catalog') {
      await saveAndShareBytes(
        `catalog-labels-weights-${stamp}.xlsx`,
        buildEditableCatalogWorkbook(products, stockByProductId, dict),
        XLSX_MIME,
      );
    } else if (kind === 'recognition') {
      await saveAndShareBytes(
        `table-recognition-${stamp}.xlsx`,
        buildRecognitionWorkbook(data, products),
        XLSX_MIME,
      );
    } else {
      await saveAndShareBytes(
        `CSO-Extract-${stamp}.xlsx`,
        buildCsoWorkbook({
          teamName,
          locations,
          products,
          stock,
          movements,
          shortages,
          transfers,
          terms: data.terms,
          journalRows,
          customers,
        }),
        XLSX_MIME,
      );
    }
  }

  // Preview Evaluation
  const stockByQtyKey = useMemo(() => {
    const m = new Map<string, number>();
    for (const [k, s] of stockByLocProd.entries()) m.set(k, s.qty);
    return m;
  }, [stockByLocProd]);

  const places = useMemo(
    () => activeLocs.map((l) => ({ id: l.id, code: l.code, name: l.name, aliases: l.aliases ?? [] })),
    [activeLocs],
  );
  const defaultPlace = useMemo(
    () => places.find((p) => p.id === effectiveDefaultLocId) ?? places[0] ?? null,
    [places, effectiveDefaultLocId],
  );

  const catalogCheck = useMemo(
    () => (sheet && action === 'update_catalog' ? parseGuidedCatalogUpdates(sheet, products, dict) : null),
    [sheet, action, products, dict],
  );
  const addItemsCheck = useMemo(
    () => (sheet && action === 'add_items' ? checkImport(sheet, dict, products, standardName, places) : null),
    [sheet, action, dict, products, standardName, places],
  );
  const opnameCheck = useMemo(
    () =>
      sheet && action === 'stock_opname'
        ? checkAdjustments(sheet, dict, products, {
            standardGrade: standardName,
            standardGradeId: standardTerm?.id ?? null,
            places,
            defaultLocation: defaultPlace,
            stockByKey: stockByQtyKey,
            defaultNote: opnameNote.trim() || 'Stock Opname',
          })
        : null,
    [sheet, action, dict, products, standardName, standardTerm?.id, places, defaultPlace, stockByQtyKey, opnameNote],
  );
  const recognitionCheck = useMemo(
    () => (sheet && action === 'update_recognition' ? parseGuidedRecognitionImport(sheet, data) : null),
    [sheet, action, data],
  );

  const previewRows: PreviewRowItem[] = useMemo(() => {
    if (catalogCheck) {
      return catalogCheck.rows.map((r) => {
        const badge: PreviewBadge =
          r.status === 'update'
            ? 'Update'
            : r.status === 'same'
              ? 'No Change'
              : r.status === 'exceeds_labels'
                ? 'Exceeds 3 Labels'
                : r.status === 'not_found'
                  ? 'Not Found / Fix'
                  : 'Problem';
        const color =
          badge === 'Update'
            ? colors.in
            : badge === 'Exceeds 3 Labels' || badge === 'Not Found / Fix'
              ? colors.warn
              : badge === 'Problem'
                ? colors.out
                : colors.muted;
        return {
          key: `cu:${r.row}`,
          rowNum: r.row,
          badge,
          color,
          title: `${r.itemName}${r.code ? ` (${r.code})` : ''}`,
          before: r.beforeText,
          after: r.afterText,
          detail: r.problem,
        };
      });
    }
    if (addItemsCheck) {
      return addItemsCheck.rows.map((r) => {
        const badge: PreviewBadge =
          r.status === 'new' ? 'New' : r.status === 'problem' ? 'Problem' : 'No Change';
        const color = badge === 'New' ? colors.in : badge === 'Problem' ? colors.out : colors.muted;
        return {
          key: `add:${r.row}`,
          rowNum: r.row,
          badge,
          color,
          title: r.name ?? r.source,
          before: r.status === 'exists' ? 'Already in catalog' : 'Not in catalog',
          after: r.item
            ? `${r.item.unit}${r.item.weight_kg != null ? ` · ${r.item.weight_kg}kg` : ''}${r.item.qty ? ` · open ${r.item.qty}` : ''}`
            : '',
          detail: r.problem,
        };
      });
    }
    if (opnameCheck) {
      return opnameCheck.rows.map((r) => {
        const badge: PreviewBadge =
          r.status === 'adjust'
            ? 'Update'
            : r.status === 'same'
              ? 'No Change'
              : r.status === 'not_found'
                ? 'Not Found / Fix'
                : 'Problem';
        const color =
          badge === 'Update' ? colors.in : badge === 'Not Found / Fix' ? colors.warn : badge === 'Problem' ? colors.out : colors.muted;
        return {
          key: `adj:${r.row}`,
          rowNum: r.row,
          badge,
          color,
          title: `${r.productName ?? r.source}${r.locationCode ? ` @ ${r.locationCode}` : ''}`,
          before: r.currentQty != null ? `${formatQty(r.currentQty)} ${r.unit ?? ''}` : '—',
          after: r.qty != null ? `${formatQty(r.qty)} ${r.unit ?? ''}` : '—',
          detail: r.problem,
        };
      });
    }
    if (recognitionCheck) {
      return recognitionCheck.rows.map((r) => {
        const badge: PreviewBadge =
          r.status === 'new'
            ? 'New'
            : r.status === 'update'
              ? 'Update'
              : r.status === 'same'
                ? 'No Change'
                : 'Problem';
        const color = badge === 'New' || badge === 'Update' ? colors.in : badge === 'Problem' ? colors.out : colors.muted;
        return {
          key: `rec:${r.row}`,
          rowNum: r.row,
          badge,
          color,
          title: r.name,
          before: r.beforeText,
          after: r.afterText,
          detail: r.problem,
        };
      });
    }
    return [];
  }, [catalogCheck, addItemsCheck, opnameCheck, recognitionCheck]);

  const badgeCounts = useMemo(() => {
    const c: Record<PreviewBadge, number> = {
      Update: 0,
      New: 0,
      'No Change': 0,
      'Exceeds 3 Labels': 0,
      'Not Found / Fix': 0,
      Problem: 0,
    };
    previewRows.forEach((r) => c[r.badge]++);
    return c;
  }, [previewRows]);

  const visiblePreviewRows = previewRows.filter((r) => badgeFilter === 'all' || r.badge === badgeFilter);

  const actionableCount = useMemo(() => {
    if (catalogCheck) return catalogCheck.updates.length;
    if (addItemsCheck) return addItemsCheck.rows.filter((r) => r.status === 'new' && r.item).length;
    if (opnameCheck) return opnameCheck.rows.filter((r) => r.status === 'adjust' && r.payload).length;
    if (recognitionCheck) return recognitionCheck.categories.length + recognitionCheck.terms.length;
    return 0;
  }, [catalogCheck, addItemsCheck, opnameCheck, recognitionCheck]);

  const missingTermsBlocked =
    action === 'add_items' && !!addItemsCheck && addItemsCheck.newEntries.length > 0 && !allowNewTerms;

  async function applyGuidedChanges() {
    if (!actionableCount) return;
    setBusy(true);
    try {
      if (catalogCheck && catalogCheck.updates.length > 0) {
        let updated = 0;
        for (let i = 0; i < catalogCheck.updates.length; i += 500) {
          const res = await bulkUpdateProducts(catalogCheck.updates.slice(i, i + 500));
          updated += res.updated_count;
        }
        setResultMsg(`Updated ${updated} catalog SKU(s) cleanly with zero duplicate items created.`);
      } else if (addItemsCheck) {
        const items = addItemsCheck.rows.filter((r) => r.status === 'new' && r.item).map((r) => r.item!);
        let added = 0;
        let skipped = 0;
        let stocked = 0;
        for (let i = 0; i < items.length; i += 500) {
          const res = await importItems(items.slice(i, i + 500), allowNewTerms);
          added += res.added;
          skipped += res.skipped;
          stocked += res.stocked ?? 0;
        }
        setResultMsg(`Added ${added} new SKU(s) (${skipped} skipped, ${stocked} opening balances recorded).`);
      } else if (opnameCheck) {
        const rowsToApply = opnameCheck.rows.filter((r) => r.status === 'adjust' && r.payload).map((r) => r.payload!);
        let adjusted = 0;
        let unchanged = 0;
        for (let i = 0; i < rowsToApply.length; i += 500) {
          const res = await importAdjustments(rowsToApply.slice(i, i + 500), opnameNote.trim() || 'Stock Opname');
          adjusted += res.adjusted;
          unchanged += res.unchanged;
        }
        setResultMsg(
          `Recorded ${adjusted} audited Stock Opname adjustment(s) (${unchanged} unchanged). All movements tagged "Updated with WEB".`,
        );
      } else if (recognitionCheck) {
        const res = await bulkUpsertRecognition({
          categories: recognitionCheck.categories,
          terms: recognitionCheck.terms,
        });
        setResultMsg(
          `Saved ${res.categories_saved} category row(s) and ${res.terms_saved} recognition term row(s).`,
        );
      }
      await onAfterApply();
      setStep(4);
    } catch (e) {
      onBanner({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={{ gap: 12 }}>
      {/* Stepper Header */}
      <Card style={{ gap: 10 }}>
        <View style={[styles.row, { flexWrap: 'wrap', gap: 10, justifyContent: 'space-between', alignItems: 'center' }]}>
          <View style={styles.chipRow}>
            {([1, 2, 3, 4] as const).map((s) => {
              const titles: Record<number, string> = {
                1: '1. Choose Action & Template',
                2: '2. Upload or Paste Rows',
                3: '3. Review Before → After',
                4: '4. Apply Summary',
              };
              return (
                <Chip
                  key={s}
                  label={titles[s]}
                  active={step === s}
                  onPress={() => {
                    if (s <= 2 || (s === 3 && sheet)) setStep(s);
                  }}
                />
              );
            })}
          </View>
          {sourceName && <Text style={styles.muted}>Source: {sourceName}</Text>}
        </View>
      </Card>

      {/* STEP 1 */}
      {step === 1 && (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
          <Card style={{ flex: 1, minWidth: 290, gap: 10, borderColor: action === 'update_catalog' ? colors.primary : colors.border }}>
            <Text style={styles.title}>1. Update Labels & Weights</Text>
            <Text style={styles.muted}>
              Bulk edit Labels (max 3), Weight / Unit (KG), Brand, Unit, Min Stock, or Active on existing SKUs without creating duplicates.
            </Text>
            <View style={[styles.row, { flexWrap: 'wrap' }]}>
              <Button
                title="Download Pre-Filled (.xlsx)"
                variant="outline"
                onPress={() => {
                  setAction('update_catalog');
                  void downloadActionTemplate(true);
                }}
              />
              <Button
                title="Blank Template"
                variant="outline"
                onPress={() => {
                  setAction('update_catalog');
                  void downloadActionTemplate(false);
                }}
              />
              <Button
                title="Next: Upload / Paste →"
                onPress={() => {
                  setAction('update_catalog');
                  setStep(2);
                }}
              />
            </View>
          </Card>

          <Card style={{ flex: 1, minWidth: 290, gap: 10, borderColor: action === 'add_items' ? colors.primary : colors.border }}>
            <Text style={styles.title}>2. Add New Items</Text>
            <Text style={styles.muted}>
              Import brand-new SKUs with Category, Grade, Label 1–3, Size 1–5, Brand, Mark, Unit, Weight / Unit (KG), and optional Opening Stock.
            </Text>
            <View style={[styles.row, { flexWrap: 'wrap' }]}>
              <Button
                title="Download Template (.xlsx)"
                variant="outline"
                onPress={() => {
                  setAction('add_items');
                  void downloadActionTemplate(false);
                }}
              />
              <Button
                title="Next: Upload / Paste →"
                onPress={() => {
                  setAction('add_items');
                  setStep(2);
                }}
              />
            </View>
          </Card>

          <Card style={{ flex: 1, minWidth: 290, gap: 10, borderColor: action === 'stock_opname' ? colors.primary : colors.border }}>
            <Text style={styles.title}>3. Stock Opname / Count</Text>
            <Text style={styles.muted}>
              Commit audited real-time counts per Location using Code or Item Name. Zero duplicates; every adjustment logs a movement with &quot;Updated with WEB&quot;.
            </Text>
            <View style={[styles.row, { flexWrap: 'wrap' }]}>
              <Button
                title="Download Pre-Filled Stock (.xlsx)"
                variant="outline"
                onPress={() => {
                  setAction('stock_opname');
                  void downloadActionTemplate(true);
                }}
              />
              <Button
                title="Blank Template"
                variant="outline"
                onPress={() => {
                  setAction('stock_opname');
                  void downloadActionTemplate(false);
                }}
              />
              <Button
                title="Next: Upload / Paste →"
                onPress={() => {
                  setAction('stock_opname');
                  setStep(2);
                }}
              />
            </View>
          </Card>

          <Card style={{ flex: 1, minWidth: 290, gap: 10, borderColor: action === 'update_recognition' ? colors.primary : colors.border }}>
            <Text style={styles.title}>4. Update Table Recognition</Text>
            <Text style={styles.muted}>
              Bulk update Category aliases or Label / Grade / Brand / Mark entries using human-readable names (zero UUIDs).
            </Text>
            <View style={[styles.row, { flexWrap: 'wrap' }]}>
              <Button
                title="Download Recognition (.xlsx)"
                variant="outline"
                onPress={() => {
                  setAction('update_recognition');
                  void downloadActionTemplate(true);
                }}
              />
              <Button
                title="Next: Upload / Paste →"
                onPress={() => {
                  setAction('update_recognition');
                  setStep(2);
                }}
              />
            </View>
          </Card>

          <Card style={{ flex: 1, minWidth: 290, gap: 10 }}>
            <Text style={styles.title}>5. Export Readable Reports</Text>
            <Text style={styles.muted}>
              Clean Excel workbooks with frozen header rows, auto-filters, #,##0 & KG formats, zero UUIDs, and a How To Read &amp; Edit tab.
            </Text>
            <View style={[styles.row, { flexWrap: 'wrap' }]}>
              <Button title="Catalog + Labels + Weight (.xlsx)" variant="outline" onPress={() => downloadReport('catalog')} />
              <Button title="Table Recognition (.xlsx)" variant="outline" onPress={() => downloadReport('recognition')} />
              <Button title="Full CSO Audit Workbook (.xlsx)" onPress={() => downloadReport('cso')} />
            </View>
          </Card>
        </View>
      )}

      {/* STEP 2 */}
      {step === 2 && (
        <Card style={{ gap: 12 }}>
          <View style={[styles.row, { justifyContent: 'space-between', flexWrap: 'wrap' }]}>
            <View style={styles.chipRow}>
              <Text style={styles.label}>Mode:</Text>
              {(
                [
                  ['update_catalog', 'Update Labels & Weights'],
                  ['add_items', 'Add New Items'],
                  ['stock_opname', 'Stock Opname / Count'],
                  ['update_recognition', 'Update Recognition'],
                ] as const
              ).map(([k, lbl]) => (
                <Chip key={k} label={lbl} active={action === k} onPress={() => setAction(k)} />
              ))}
            </View>
            <Button title="← Back to Templates" variant="outline" onPress={() => setStep(1)} />
          </View>

          <View
            ref={dropZoneRef}
            style={{
              borderWidth: 2,
              borderStyle: 'dashed',
              borderColor: colors.primary,
              borderRadius: 12,
              padding: 20,
              backgroundColor: colors.bg,
              alignItems: 'center',
              gap: 10,
            }}
          >
            <Text style={{ fontWeight: '800', color: colors.text, fontSize: fs(15) }}>
              Drag &amp; drop an .xlsx or .csv file here, or click Browse
            </Text>
            <Button title="Browse .xlsx / .csv File" onPress={handlePickFile} />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={styles.label}>Or Paste Directly from Excel / Google Sheets (include header row):</Text>
            <TextInput
              ref={pasteInputRef}
              style={[styles.input, { minHeight: 160, textAlignVertical: 'top', fontFamily: Platform.OS === 'web' ? 'monospace' : undefined }]}
              multiline
              placeholder={'Code\tItem Name\tLabel 1\tWeight / Unit (KG)\nSKU-01\tPLAT BESI B · SS400 · 10mm × 4\' × 8\' · KP\tSS400\t62.8'}
              placeholderTextColor={colors.muted}
              value={pasteText}
              onChangeText={setPasteText}
            />
            <View style={[styles.row, { justifyContent: 'flex-end' }]}>
              <Button title="Clear" variant="outline" color={colors.muted} onPress={() => setPasteText('')} />
              <Button title="Preview Pasted Rows →" onPress={handleParsePaste} disabled={!pasteText.trim()} />
            </View>
          </View>
        </Card>
      )}

      {/* STEP 3 */}
      {step === 3 && (
        <View style={{ gap: 12 }}>
          <Card style={{ gap: 10 }}>
            <View style={[styles.row, { justifyContent: 'space-between', flexWrap: 'wrap', alignItems: 'center' }]}>
              <View>
                <Text style={styles.title}>Before → After Preview ({previewRows.length} rows parsed)</Text>
                <Text style={styles.muted}>Source: {sourceName}</Text>
              </View>
              <View style={styles.row}>
                <Button title="← Change Input" variant="outline" onPress={() => setStep(2)} />
                <Button
                  title={`Apply ${actionableCount} Change${actionableCount === 1 ? '' : 's'}`}
                  loading={busy}
                  disabled={!actionableCount || missingTermsBlocked}
                  onPress={applyGuidedChanges}
                />
              </View>
            </View>

            {action === 'stock_opname' && activeLocs.length > 0 && (
              <View style={{ gap: 8, paddingTop: 6, borderTopWidth: 1, borderTopColor: colors.border }}>
                <Text style={styles.label}>Default Location (when Location column is blank)</Text>
                <LocationPicker locations={activeLocs} value={effectiveDefaultLocId} onChange={setDefaultLocId} />
                <TextInput
                  style={styles.input}
                  placeholder="Adjustment Note (e.g. Stock Opname)"
                  placeholderTextColor={colors.muted}
                  value={opnameNote}
                  onChangeText={setOpnameNote}
                />
              </View>
            )}

            {action === 'add_items' && addItemsCheck && addItemsCheck.newEntries.length > 0 && (
              <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center', paddingTop: 6 }]}>
                <Text style={{ flex: 1, color: allowNewTerms ? colors.text : colors.warn, fontWeight: '700' }}>
                  Missing Recognition entries: {addItemsCheck.newEntries.join(', ')}
                </Text>
                <View style={styles.row}>
                  <Text style={styles.muted}>Create missing terms</Text>
                  <Switch value={allowNewTerms} onValueChange={setAllowNewTerms} />
                </View>
              </View>
            )}

            <View style={styles.chipRow}>
              <Chip label={`All (${previewRows.length})`} active={badgeFilter === 'all'} onPress={() => setBadgeFilter('all')} />
              {BADGE_ORDER.map((b) =>
                badgeCounts[b] > 0 ? (
                  <Chip
                    key={b}
                    label={`${b} (${badgeCounts[b]})`}
                    active={badgeFilter === b}
                    onPress={() => setBadgeFilter(b)}
                  />
                ) : null,
              )}
            </View>
          </Card>

          <Card style={{ padding: 10, gap: 6 }}>
            <View style={{ flexDirection: 'row', paddingVertical: 8, paddingHorizontal: 8, backgroundColor: colors.bg, gap: 10 }}>
              <Text style={[styles.label, { width: 55 }]}>Row</Text>
              <Text style={[styles.label, { width: 135 }]}>Status</Text>
              <Text style={[styles.label, { flex: 1.2 }]}>Item / Entry</Text>
              <Text style={[styles.label, { flex: 1 }]}>Before</Text>
              <Text style={[styles.label, { flex: 1 }]}>After / Issue</Text>
            </View>

            {visiblePreviewRows.slice(0, 200).map((r) => (
              <View
                key={r.key}
                style={{
                  flexDirection: 'row',
                  gap: 10,
                  paddingVertical: 8,
                  paddingHorizontal: 8,
                  borderBottomWidth: 1,
                  borderBottomColor: colors.border,
                  borderLeftWidth: 4,
                  borderLeftColor: r.color,
                  alignItems: 'center',
                }}
              >
                <Text style={{ width: 55, color: colors.muted }}>{r.rowNum}</Text>
                <Text style={{ width: 135, fontWeight: '800', color: r.color, fontSize: fs(12) }}>{r.badge}</Text>
                <Text style={{ flex: 1.2, color: colors.text, fontWeight: '700' }}>{r.title}</Text>
                <Text style={{ flex: 1, color: colors.muted, fontSize: fs(12) }}>{r.before || '—'}</Text>
                <Text style={{ flex: 1, color: r.detail ? colors.out : colors.in, fontWeight: '600', fontSize: fs(12) }}>
                  {r.detail ?? (r.after || '—')}
                </Text>
              </View>
            ))}
            {visiblePreviewRows.length > 200 && (
              <Text style={styles.muted}>Showing first 200 of {visiblePreviewRows.length} rows in preview; all valid rows will be applied.</Text>
            )}
          </Card>
        </View>
      )}

      {/* STEP 4 */}
      {step === 4 && (
        <Card style={{ borderColor: colors.in, gap: 12 }}>
          <Text style={[styles.title, { color: colors.in }]}>Import / Bulk Update Completed</Text>
          <Text style={{ fontSize: fs(15), color: colors.text, fontWeight: '700' }}>{resultMsg}</Text>
          <View style={styles.row}>
            <Button
              title="Run Another Import / Export"
              onPress={() => {
                setSheet(null);
                setSourceName(null);
                setPasteText('');
                setResultMsg(null);
                setStep(1);
              }}
            />
          </View>
        </Card>
      )}
    </View>
  );
}
