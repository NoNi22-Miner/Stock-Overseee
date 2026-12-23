import * as DocumentPicker from 'expo-document-picker';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Platform, Pressable, ScrollView, TextInput, useWindowDimensions, View } from 'react-native';
import { KeyboardScrollView } from '../components/KeyboardView';
import { ItemPicker } from '../components/ItemPicker';
import { LocationPicker } from '../components/LocationPicker';
import { Button, Card, Chip, Field, styles, Text } from '../components/ui';
import {
  formatQty,
  listLocations,
  listProducts,
  recordAdjustment,
} from '../lib/api';
import { useAuth, useLocationAccess, useMoveAccess, useRole } from '../lib/auth';
import { buildCsv, formatLocalDate, formatLocalTime, parseLocalDateTimeIso } from '../lib/docTime';
import { CSV_MIME, readPickedAssetBytes, saveAndShareBytes } from '../lib/fileDownload';
import {
  defaultGradeTerm,
  familyKey,
  gradeList,
  gradeShort,
  gradeVersions,
  mappedGradeId,
  versionName,
} from '../lib/grades';
import { allocateStockJournalCode } from '../lib/journalSeq';
import { submitScan } from '../lib/offline';
import { parsePaperLines, parseSpreadsheetBatchRows } from '../lib/paperBatch';
import { useRecognition } from '../lib/recognition';
import { allowsDecimals, buildCatalogIndex, cleanText, isSure, rankItems, splitName } from '../lib/recognize';
import { can } from '../lib/roles';
import { identifyScanItems } from '../lib/scanItems';
import { addCartLine, sanitizeDocTypeCode, type CartAlternative, type CartLine } from '../lib/scanLayers';
import { supabase } from '../lib/supabase';
import { colors, fs, kindColor } from '../lib/theme';
import type { Location, MovementKind, Product } from '../lib/types';
import { appendWebNote, stripWebNote, webNoteTagForKind } from '../lib/webNote';
import { readCsv, readXlsx } from '../lib/xlsx';

type PaperRow = CartLine & {
  rowNote?: string;
};

type ValidatedRow = {
  row: PaperRow;
  qty: number;
  have: number;
  after: number;
  missing: number;
};

const DEFAULT_DOC_TYPES = ['DO', 'TGO', 'OTC'];

const NOTE_PRESETS: Record<MovementKind, string[]> = {
  IN: ['Paper DO In', 'Supplier Delivery Slip', 'Restock Receiving Sheet'],
  OUT: ['Paper DO Out', 'Customer Pickup Slip', 'Manual Dispatch Note'],
  TRANSFER: ['TGO Paper Transfer', 'Inter-Warehouse Dispatch'],
  ADJUST: ['CSO Physical Count Correction', 'Opname Sheet Audit', 'Damage / Shrinkage Adjust'],
};

const MODE_LABELS: Record<MovementKind, string> = {
  IN: 'Stock IN',
  OUT: 'Stock OUT',
  TRANSFER: 'Transfer',
  ADJUST: 'Adjust / Opname',
};

export default function PaperEntryScreen() {
  const params = useLocalSearchParams<{ mode?: string }>();
  const role = useRole();
  const { profile, session } = useAuth();
  const canUse = useLocationAccess();
  const canMove = useMoveAccess();
  const recognition = useRecognition();
  const { width } = useWindowDimensions();
  const isWide = width >= 900;
  const isWeb = Platform.OS === 'web';

  const allowMove = can.moveStock(role);
  const allowTransfer = can.transfer(role, !!profile?.can_transfer);
  const allowAdjust = can.adjustStock(role);
  const allowedModes = useMemo<MovementKind[]>(() => {
    const list: MovementKind[] = [];
    if (allowMove) list.push('IN', 'OUT');
    if (allowTransfer) list.push('TRANSFER');
    if (allowAdjust) list.push('ADJUST');
    return list;
  }, [allowAdjust, allowMove, allowTransfer]);

  const initialMode: MovementKind =
    params.mode === 'IN' || params.mode === 'OUT' || params.mode === 'TRANSFER' || params.mode === 'ADJUST'
      ? params.mode
      : 'IN';
  const [selectedMode, setMode] = useState<MovementKind>(
    allowedModes.includes(initialMode) ? initialMode : (allowedModes[0] ?? 'IN'),
  );
  const mode = allowedModes.includes(selectedMode) ? selectedMode : (allowedModes[0] ?? 'IN');
  const teamId = profile?.team_id ?? null;

  const [locations, setLocations] = useState<Location[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [stockMap, setStockMap] = useState<Map<string, number>>(new Map());
  const [docTypes, setDocTypes] = useState<string[]>(DEFAULT_DOC_TYPES);
  const [loading, setLoading] = useState(true);

  const [fromId, setFromId] = useState<string | null>(null);
  const [toId, setToId] = useState<string | null>(null);

  const [docType, setDocType] = useState('DO');
  const [customDocType, setCustomDocType] = useState('');
  const [docNumber, setDocNumber] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [containerNumber, setContainerNumber] = useState('');
  const [docDate, setDocDate] = useState(() => formatLocalDate());
  const [docTime, setDocTime] = useState(() => formatLocalTime());
  const [note, setNote] = useState('');

  // Quick Add / Search / Paper Paste / Browse
  const [searchQuery, setSearchQuery] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [showBrowse, setShowBrowse] = useState(false);
  const [unmatchedLog, setUnmatchedLog] = useState<string[]>([]);

  // Batch Grid Rows
  const [rows, setRows] = useState<PaperRow[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [statusBanner, setStatusBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [locs, prods, stockRes, teamRes] = await Promise.all([
        listLocations(true),
        listProducts(),
        supabase.from('stock_levels').select('product_id, location_id, qty'),
        teamId
          ? supabase.from('teams').select('doc_types').eq('id', teamId).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
      ]);
      if (!mounted.current) return;
      setLocations(locs);
      setProducts(prods);

      const map = new Map<string, number>();
      if (!stockRes.error && Array.isArray(stockRes.data)) {
        for (const s of stockRes.data as { product_id: string; location_id: string; qty: number | string }[]) {
          map.set(`${s.product_id}|${s.location_id}`, Number(s.qty ?? 0));
        }
      }
      setStockMap(map);

      const rawDocTypes = (teamRes?.data as { doc_types?: string[] | null } | null)?.doc_types;
      if (Array.isArray(rawDocTypes) && rawDocTypes.length > 0) {
        const cleaned = rawDocTypes.map((d) => sanitizeDocTypeCode(d)).filter(Boolean);
        if (cleaned.length) {
          setDocTypes(cleaned);
          setDocType((cur) => (cleaned.includes(cur) ? cur : cleaned[0]));
        }
      }

      const permitted = locs.filter((l) => canMove(l.id));
      const pool = permitted.length ? permitted : locs.filter((l) => canUse(l.id));
      if (pool.length) {
        setFromId((cur) => (cur && pool.some((l) => l.id === cur) ? cur : pool[0].id));
        setToId((cur) => (cur && pool.some((l) => l.id === cur) ? cur : (pool[1] ?? pool[0]).id));
      }
    } catch (e) {
      if (mounted.current) setStatusBanner({ ok: false, text: (e as Error).message });
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [canMove, canUse, teamId]);

  useFocusEffect(
    useCallback(() => {
      loadData();
    }, [loadData]),
  );

  const activeProducts = useMemo(() => products.filter((p) => p.is_active), [products]);
  const catalogIndex = useMemo(() => buildCatalogIndex(activeProducts), [activeProducts]);
  const grades = useMemo(() => gradeList(recognition.data.terms), [recognition.data.terms]);
  const standardTerm = useMemo(
    () => defaultGradeTerm(recognition.data.terms, recognition.data.defaultGradeId),
    [recognition.data.terms, recognition.data.defaultGradeId],
  );
  const standardId = standardTerm?.id ?? null;

  const usableLocations = useMemo(
    () => locations.filter((l) => l.is_active !== false && canMove(l.id)),
    [locations, canMove],
  );

  const usesFrom = mode === 'OUT' || mode === 'TRANSFER' || mode === 'ADJUST';
  const usesTo = mode === 'IN' || mode === 'TRANSFER';
  const isAdjust = mode === 'ADJUST';
  const activeStockLocId = mode === 'IN' ? toId : fromId;

  const getVersionStock = useCallback(
    (p: Product, gradeId: string | null, locId: string | null): number => {
      if (!locId) return 0;
      const fk = familyKey(p);
      const match = products.find((v) => familyKey(v) === fk && (v.grade_id ?? null) === (gradeId ?? null));
      const id = match?.id ?? p.id;
      return stockMap.get(`${id}|${locId}`) ?? 0;
    },
    [products, stockMap],
  );

  const rowDisplayName = useCallback(
    (line: CartLine) => versionName(line.product, line.gradeId, recognition.dict),
    [recognition.dict],
  );

  // Quick Catalog / Size+Label Search results
  const searchResults = useMemo(() => {
    const q = searchQuery.trim();
    if (!q) return [];
    const ruleOpts = { config: recognition.config, index: catalogIndex };
    const ranked = rankItems([q], activeProducts, recognition.dict, recognition.learned, 15, ruleOpts);
    const seen = new Set<string>(ranked.map((r) => familyKey(r.product)));

    const words = cleanText(q).split(/\s+/).filter(Boolean);
    const directHits = activeProducts
      .filter(
        (p) =>
          !seen.has(familyKey(p)) &&
          words.every((w) => p.name.toUpperCase().includes(w) || p.barcode.toUpperCase().includes(w)),
      )
      .slice(0, 12)
      .map((product) => ({ product, score: 0.9 }));

    const merged = [...ranked, ...directHits];
    const dedup: typeof merged = [];
    const outSeen = new Set<string>();
    for (const item of merged) {
      const fk = familyKey(item.product);
      if (outSeen.has(fk)) continue;
      outSeen.add(fk);
      dedup.push(item);
      if (dedup.length >= 12) break;
    }
    return dedup;
  }, [activeProducts, catalogIndex, recognition.config, recognition.dict, recognition.learned, searchQuery]);

  function pushProductToGrid(
    product: Product,
    opts?: { gradeId?: string | null; qty?: string; alternatives?: CartAlternative[]; rowNote?: string; sourceText?: string },
  ) {
    const g = opts?.gradeId !== undefined ? opts.gradeId : (product.structured ? (product.grade_id ?? standardId) : product.grade_id);
    const have = getVersionStock(product, g, activeStockLocId);
    const defaultQty = opts?.qty ?? (isAdjust ? formatQty(have) : '1');

    setRows((cur) => {
      const res = addCartLine(
        cur,
        {
          product,
          gradeId: g,
          qty: defaultQty,
          alternatives: opts?.alternatives,
          sourceText: opts?.sourceText,
        },
        100,
      );
      if (res.duplicate) {
        if (opts?.qty) {
          return cur.map((r) =>
            familyKey(r.product) === familyKey(product) && r.gradeId === g
              ? { ...r, qty: opts.qty!, rowNote: opts.rowNote ?? r.rowNote }
              : r,
          );
        }
        return cur;
      }
      if (!res.added) return cur;
      const last = res.next[res.next.length - 1];
      const nextRow: PaperRow = { ...last, rowNote: opts?.rowNote };
      return [...res.next.slice(0, -1), nextRow];
    });
  }

  function resolveQueryToProduct(
    query: string,
    explicitBarcode?: string,
    explicitGrade?: string,
  ): {
    product: Product;
    gradeId: string | null;
    alternatives: CartAlternative[];
  } | null {
    const ruleOpts = { config: recognition.config, index: catalogIndex };
    if (explicitBarcode?.trim()) {
      const bc = explicitBarcode.trim().toUpperCase();
      const exact = catalogIndex.byBarcode.get(bc) ?? activeProducts.find((p) => p.barcode.toUpperCase() === bc);
      if (exact) {
        const g = resolveExplicitGrade(exact, explicitGrade, query);
        return { product: exact, gradeId: g, alternatives: [{ product: exact, score: 1 }] };
      }
    }

    const cleanQ = cleanText(query);
    const exactName = activeProducts.find((p) => cleanText(p.name) === cleanQ || cleanText(p.barcode) === cleanQ);
    if (exactName) {
      const g = resolveExplicitGrade(exactName, explicitGrade, query);
      return { product: exactName, gradeId: g, alternatives: [{ product: exactName, score: 1 }] };
    }

    const hits = identifyScanItems([query], activeProducts, recognition.dict, recognition.learned, ruleOpts);
    if (hits.length > 0) {
      const best = hits[0];
      const alts: CartAlternative[] = [];
      const seenFam = new Set<string>();
      for (const a of best.alternatives ?? []) {
        const fk = familyKey(a.product);
        if (!seenFam.has(fk)) {
          seenFam.add(fk);
          alts.push({ product: a.product, score: a.score });
        }
      }
      const g = resolveExplicitGrade(best.product, explicitGrade, query, best.gradeId);
      return { product: best.product, gradeId: g, alternatives: alts };
    }

    const ranked = rankItems([query], activeProducts, recognition.dict, recognition.learned, 6, ruleOpts);
    if (ranked.length > 0 && (isSure(ranked) || ranked[0].score >= 0.52)) {
      const best = ranked[0].product;
      const g = resolveExplicitGrade(best, explicitGrade, query);
      return {
        product: best,
        gradeId: g,
        alternatives: ranked.map((m) => ({ product: m.product, score: m.score })),
      };
    }
    return null;
  }

  function resolveExplicitGrade(
    product: Product,
    explicitGrade?: string,
    query?: string,
    detectedGradeId?: string | null,
  ): string | null {
    if (!product.structured) return product.grade_id;
    if (explicitGrade?.trim()) {
      const target = explicitGrade.trim().toUpperCase();
      const matched = grades.find((g) => g.name.toUpperCase() === target || (g.aliases ?? []).some((a) => a.toUpperCase() === target));
      if (matched) return matched.id;
    }
    if (detectedGradeId !== undefined) return detectedGradeId ?? product.grade_id ?? standardId;
    if (query) {
      const parts = splitName(query, recognition.dict, true);
      const mapped = mappedGradeId(parts, recognition.dict);
      if (mapped) return mapped;
    }
    return product.grade_id ?? standardId;
  }

  function parsePastedPaper() {
    const parsed = parsePaperLines(pasteText);
    if (!parsed.length) {
      setStatusBanner({ ok: false, text: 'Paste at least one line like: Plat besi 8mm x 4ft x 8ft = 5' });
      return;
    }
    const misses: string[] = [];
    let matchedCount = 0;

    for (const entry of parsed) {
      const resolved = resolveQueryToProduct(entry.query);
      if (!resolved) {
        misses.push(`Line ${entry.lineNumber}: "${entry.raw}"`);
        continue;
      }
      matchedCount += 1;
      pushProductToGrid(resolved.product, {
        gradeId: resolved.gradeId,
        qty: entry.qtyText || undefined,
        alternatives: resolved.alternatives,
        sourceText: entry.raw,
      });
    }
    setUnmatchedLog(misses);
    setStatusBanner({
      ok: matchedCount > 0,
      text: `Parsed ${matchedCount} line${matchedCount === 1 ? '' : 's'} into the grid${misses.length ? ` (${misses.length} unmatched below)` : ''}.`,
    });
    if (matchedCount > 0 && !misses.length) setPasteText('');
  }

  async function importSpreadsheetBatch() {
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: [
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'text/csv',
          'text/comma-separated-values',
          '*/*',
        ],
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets?.[0]) return;
      const asset = picked.assets[0];
      const bytes = await readPickedAssetBytes(asset);
      const nameLower = (asset.name ?? '').toLowerCase();
      const rawRows = nameLower.endsWith('.csv')
        ? readCsv(new TextDecoder().decode(bytes))
        : readXlsx(bytes);
      const parsed = parseSpreadsheetBatchRows(rawRows);
      if (!parsed.length) {
        Alert.alert('Empty file', 'No rows were found in that spreadsheet.');
        return;
      }

      const misses: string[] = [];
      let matchedCount = 0;
      for (const r of parsed) {
        const resolved = resolveQueryToProduct(r.itemQuery, r.barcode, r.gradeText);
        if (!resolved) {
          misses.push(`Row ${r.rowNumber}: "${r.source}"`);
          continue;
        }
        matchedCount += 1;
        pushProductToGrid(resolved.product, {
          gradeId: resolved.gradeId,
          qty: r.qtyText || undefined,
          alternatives: resolved.alternatives,
          rowNote: r.rowNote || undefined,
          sourceText: r.source,
        });
      }
      setUnmatchedLog(misses);
      setStatusBanner({
        ok: matchedCount > 0,
        text: `Imported ${matchedCount} item${matchedCount === 1 ? '' : 's'} from ${asset.name ?? 'spreadsheet'}${misses.length ? ` (${misses.length} unmatched)` : ''}.`,
      });
    } catch (e) {
      Alert.alert('Could not read file', (e as Error).message);
    }
  }

  async function downloadBatchTemplate() {
    const csvBytes = buildCsv([
      ['Barcode', 'Item', 'Grade', 'Qty', 'Note'],
      ['', 'Plat besi 8mm x 4ft x 8ft', 'B', '5', 'Paper DO line'],
      ['', '15mmx4x8 KP NS', 'B', '12', 'Check grade'],
    ]);
    await saveAndShareBytes(`paper-batch-template-${formatLocalDate()}.csv`, csvBytes, CSV_MIME, 'Batch Paper Template');
  }

  // Validation & live preview
  const validation = useMemo(() => {
    const rowErrors = new Map<string, string>();
    const validJobs: ValidatedRow[] = [];

    if (!rows.length) {
      return { rowErrors, validJobs, summaryError: 'Add at least 1 item row above.' };
    }
    if (usesFrom && !fromId) {
      return { rowErrors, validJobs, summaryError: 'Select a From / Count location.' };
    }
    if (usesTo && !toId) {
      return { rowErrors, validJobs, summaryError: 'Select a To location.' };
    }
    if (mode === 'TRANSFER' && fromId === toId) {
      return { rowErrors, validJobs, summaryError: 'From and To locations must differ.' };
    }

    for (const row of rows) {
      const raw = row.qty.trim().replace(',', '.');
      const qtyNum = Number(raw);
      const have = getVersionStock(row.product, row.gradeId, activeStockLocId);

      if (isAdjust) {
        if (raw === '' || Number.isNaN(qtyNum) || qtyNum < 0) {
          rowErrors.set(row.key, 'Enter counted qty (>= 0).');
          continue;
        }
        if (!allowsDecimals(row.product.unit) && !Number.isInteger(qtyNum)) {
          rowErrors.set(row.key, `${row.product.unit} requires whole numbers.`);
          continue;
        }
        if (qtyNum === have) {
          rowErrors.set(row.key, `Already ${formatQty(have)} ${row.product.unit} (no change).`);
          continue;
        }
        validJobs.push({ row, qty: qtyNum, have, after: qtyNum, missing: 0 });
      } else {
        if (!raw || Number.isNaN(qtyNum) || !(qtyNum > 0)) {
          rowErrors.set(row.key, 'Enter qty > 0.');
          continue;
        }
        if (!allowsDecimals(row.product.unit) && !Number.isInteger(qtyNum)) {
          rowErrors.set(row.key, `${row.product.unit} requires whole numbers.`);
          continue;
        }
        if (mode === 'IN') {
          validJobs.push({ row, qty: qtyNum, have, after: have + qtyNum, missing: 0 });
        } else {
          const deducted = Math.min(have, qtyNum);
          const missing = Math.max(0, qtyNum - have);
          validJobs.push({ row, qty: qtyNum, have, after: Math.max(0, have - deducted), missing });
        }
      }
    }

    const firstErr = rowErrors.size ? [...rowErrors.values()][0] : null;
    return { rowErrors, validJobs, summaryError: firstErr };
  }, [activeStockLocId, fromId, getVersionStock, isAdjust, mode, rows, toId, usesFrom, usesTo]);

  const effectiveDocType = sanitizeDocTypeCode(customDocType) || sanitizeDocTypeCode(docType) || 'DO';
  const cleanedNote = stripWebNote(note);
  const noteMissingOnWeb = isWeb && !cleanedNote;
  const finalPreviewNote = appendWebNote(cleanedNote || (mode === 'ADJUST' ? 'Physical stock count' : ''), mode);
  const shortageRowsCount = validation.validJobs.filter((j) => j.missing > 0).length;

  async function submitBatch() {
    if (validation.summaryError) {
      setStatusBanner({ ok: false, text: validation.summaryError });
      return;
    }
    if (noteMissingOnWeb) {
      setStatusBanner({
        ok: false,
        text: `A written paper note / reason is required on Web (${webNoteTagForKind(mode)}).`,
      });
      return;
    }
    const isoDocAt = parseLocalDateTimeIso(docDate, docTime);
    if (!isoDocAt) {
      setStatusBanner({ ok: false, text: 'Enter valid Date (YYYY-MM-DD) and Time (HH:mm).' });
      return;
    }

    setSubmitting(true);
    setStatusBanner(null);

    try {
      const { journalCode } =
        session?.user.id
          ? await allocateStockJournalCode({
              userId: session.user.id,
              profile,
              date: new Date(isoDocAt),
            })
          : { journalCode: null };

      const cleanDocNum = docNumber.trim() || null;
      const cleanCustomer = customerName.trim() || null;
      const cleanContainer = containerNumber.trim().toUpperCase() || null;
      const baseNote = isWeb ? appendWebNote(cleanedNote, mode) : cleanedNote;
      const locCodeById = new Map(locations.map((l) => [l.id, l.code]));

      let posted = 0;
      let totalMissing = 0;

      for (let i = 0; i < validation.validJobs.length; i++) {
        const job = validation.validJobs[i];
        const p = job.row.product;
        const g = job.row.gradeId;
        const showGrades = p.structured && grades.length > 0;
        const fk = familyKey(p);
        const version = products.find((v) => familyKey(v) === fk && (v.grade_id ?? null) === (g ?? null));
        const itemName = rowDisplayName(job.row);
        const rowNoteText = [baseNote, job.row.rowNote?.trim()].filter(Boolean).join(' · ');

        if (isAdjust) {
          await recordAdjustment({
            productId: showGrades ? p.id : (version?.id ?? p.id),
            locationId: fromId!,
            newQty: job.qty,
            note: rowNoteText,
            grade: showGrades ? { id: g } : undefined,
            docType: effectiveDocType,
            docNumber: cleanDocNum,
            docAt: isoDocAt,
            journalCode: journalCode || null,
            containerNumber: cleanContainer,
            customerName: cleanCustomer,
          });
        } else {
          await submitScan({
            kind: mode,
            product_id: showGrades ? p.id : (version?.id ?? p.id),
            product_name: itemName,
            ...(showGrades ? { pick_grade: true, grade_id: g } : {}),
            unit: p.unit,
            qty: job.qty,
            from_id: usesFrom ? fromId : null,
            to_id: usesTo ? toId : null,
            from_code: usesFrom && fromId ? (locCodeById.get(fromId) ?? null) : null,
            to_code: usesTo && toId ? (locCodeById.get(toId) ?? null) : null,
            note: rowNoteText,
            doc_type: effectiveDocType,
            doc_number: cleanDocNum,
            doc_at: isoDocAt,
            journal_code: journalCode || null,
            container_number: cleanContainer,
            customer_name: cleanCustomer,
            scanned_at: isoDocAt,
          });
          if (job.missing > 0) {
            totalMissing += job.missing;
          }
        }
        posted += 1;
      }

      setRows([]);
      setNote('');
      setDocNumber('');
      await loadData();
      setStatusBanner({
        ok: true,
        text:
          `Saved ${posted} ${MODE_LABELS[mode]} row${posted === 1 ? '' : 's'}` +
          `${journalCode ? ` · Journal ${journalCode}` : ''}` +
          `${isWeb ? ` · Stamped ${webNoteTagForKind(mode)}` : ''}` +
          `${totalMissing > 0 ? ` · ${formatQty(totalMissing)} unit missing logged to Consolidation` : ''}.`,
      });
    } catch (e) {
      setStatusBanner({ ok: false, text: (e as Error).message });
    } finally {
      setSubmitting(false);
    }
  }

  if (!allowedModes.length) {
    return (
      <View style={[styles.screen, styles.pad, { justifyContent: 'center' }]}>
        <Card style={{ gap: 10 }}>
          <Text style={styles.title}>View-only access</Text>
          <Text style={styles.muted}>Your role cannot post stock movements or adjustments.</Text>
          <Button title="Go back" variant="outline" onPress={() => router.back()} />
        </Card>
      </View>
    );
  }

  return (
    <KeyboardScrollView style={styles.screen} contentContainerStyle={[styles.pad, { paddingBottom: 64, gap: 12 }]}>
      <Card style={{ borderLeftWidth: 5, borderLeftColor: kindColor[mode], gap: 6 }}>
        <View style={[styles.row, { justifyContent: 'space-between', flexWrap: 'wrap' }]}>
          <View style={{ flex: 1, minWidth: 220 }}>
            <Text style={styles.title}>Paper Batch Entry & Full Data Grid</Text>
            <Text style={styles.muted}>
              {isWeb
                ? 'Paper-only Web mode: no visual proof photos. All entries carry a directional Web audit stamp.'
                : 'Enter multi-line DO, TGO, OTC, or Stock Opname records into one grid.'}
            </Text>
          </View>
          <Chip label={loading ? 'Syncing…' : '⟳ Refresh Stock'} active={false} onPress={loadData} />
        </View>
        {isWeb && (
          <View style={{ backgroundColor: colors.primarySoft, borderRadius: 8, padding: 8 }}>
            <Text style={{ color: colors.primary, fontWeight: '700', fontSize: fs(12) }}>
              Auto Stamp Preview: {finalPreviewNote}
            </Text>
          </View>
        )}
      </Card>

      {statusBanner && (
        <Card
          style={{
            borderColor: statusBanner.ok ? colors.in : colors.out,
            backgroundColor: statusBanner.ok ? colors.card : colors.warnBg,
          }}
        >
          <Text style={{ color: statusBanner.ok ? colors.in : colors.out, fontWeight: '700' }}>
            {statusBanner.text}
          </Text>
        </Card>
      )}

      {/* Mode & Locations */}
      <Card style={{ gap: 10 }}>
        <Text style={styles.label}>1. Operation Direction (Input / Output / Transfer / Adjust)</Text>
        <View style={styles.chipRow}>
          {allowedModes.map((m) => (
            <Chip
              key={m}
              label={MODE_LABELS[m]}
              active={mode === m}
              color={kindColor[m]}
              onPress={() => {
                setMode(m);
                setStatusBanner(null);
              }}
            />
          ))}
        </View>

        <View style={[isWide ? styles.row : { gap: 10 }, { alignItems: 'flex-start' }]}>
          {usesFrom && (
            <View style={{ flex: 1, minWidth: 220 }}>
              <LocationPicker
                label={isAdjust ? 'Count Location' : 'From Location'}
                locations={usableLocations}
                value={fromId}
                onChange={setFromId}
              />
            </View>
          )}
          {usesTo && (
            <View style={{ flex: 1, minWidth: 220 }}>
              <LocationPicker
                label="To Location"
                locations={usableLocations}
                value={toId}
                onChange={setToId}
                exclude={mode === 'TRANSFER' ? fromId : null}
              />
            </View>
          )}
        </View>
      </Card>

      {/* Document & Audit Metadata */}
      <Card style={{ gap: 10 }}>
        <Text style={styles.label}>2. Paper Document, Customer, Time & Web Audit Note</Text>
        <View style={styles.chipRow}>
          {docTypes.map((dt) => (
            <Chip
              key={dt}
              label={dt}
              active={!customDocType.trim() && docType === dt}
              onPress={() => {
                setDocType(dt);
                setCustomDocType('');
              }}
            />
          ))}
        </View>

        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
          <View style={{ flex: 1, minWidth: 130 }}>
            <Field
              label="Custom Doc Initial"
              placeholder="e.g. DO / BAPB"
              value={customDocType}
              onChangeText={setCustomDocType}
              autoCapitalize="characters"
            />
          </View>
          <View style={{ flex: 1.4, minWidth: 170 }}>
            <Field label="Doc No / Slip Ref" placeholder="e.g. DO-2026-019" value={docNumber} onChangeText={setDocNumber} />
          </View>
          <View style={{ flex: 1, minWidth: 130 }}>
            <Field label="Date (YYYY-MM-DD)" value={docDate} onChangeText={setDocDate} />
          </View>
          <View style={{ flex: 0.8, minWidth: 100 }}>
            <Field label="Time (HH:mm)" value={docTime} onChangeText={setDocTime} />
          </View>
        </View>

        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
          <View style={{ flex: 1.3, minWidth: 200 }}>
            <Field
              label="Customer / Supplier Name (extracted to Directory)"
              placeholder="e.g. PT Baja Karya / Cust ATM"
              value={customerName}
              onChangeText={setCustomerName}
            />
          </View>
          <View style={{ flex: 1, minWidth: 160 }}>
            <Field
              label="Container / Plate No (optional)"
              placeholder="e.g. TEMU1234567"
              value={containerNumber}
              onChangeText={setContainerNumber}
              autoCapitalize="characters"
            />
          </View>
        </View>

        <View style={{ gap: 6 }}>
          <Text style={styles.label}>
            {isWeb ? `Paper Note / Reason (Required on Web · ${webNoteTagForKind(mode)})` : 'Paper Note / Reason'}
          </Text>
          <View style={styles.chipRow}>
            {NOTE_PRESETS[mode].map((preset) => (
              <Chip
                key={preset}
                label={preset}
                active={cleanedNote.toLowerCase() === preset.toLowerCase()}
                onPress={() => setNote(preset)}
              />
            ))}
          </View>
          <TextInput
            style={[styles.input, noteMissingOnWeb ? { borderColor: colors.warn } : null]}
            placeholder={isWeb ? 'Explain why this paper entry/adjustment is made on Web...' : 'Optional memo...'}
            placeholderTextColor={colors.muted}
            value={note}
            onChangeText={setNote}
          />
          {isWeb && (
            <Text style={styles.muted}>
              Saved note preview: <Text style={{ color: colors.text, fontWeight: '700' }}>{finalPreviewNote}</Text>
            </Text>
          )}
        </View>
      </Card>

      {/* 3 Ways to Add Items */}
      <Card style={{ gap: 10 }}>
        <View style={[styles.row, { justifyContent: 'space-between', flexWrap: 'wrap' }]}>
          <Text style={styles.label}>3. Populate Grid Rows (Search, Paper Paste, or Excel/CSV)</Text>
          <View style={styles.chipRow}>
            <Chip
              label={showBrowse ? 'Hide Category Browse' : 'Browse Catalog'}
              active={showBrowse}
              onPress={() => setShowBrowse((v) => !v)}
            />
            <Chip label="Import .xlsx / .csv" active={false} onPress={importSpreadsheetBatch} />
            <Chip label="CSV Template" active={false} onPress={downloadBatchTemplate} />
          </View>
        </View>

        {/* Quick Search */}
        <View style={styles.row}>
          <TextInput
            style={[styles.input, { flex: 1 }]}
            placeholder="Quick search by Barcode, Size + Label (e.g. 15mmx4x8 KP NS), or Item name..."
            placeholderTextColor={colors.muted}
            value={searchQuery}
            onChangeText={setSearchQuery}
            autoCapitalize="characters"
          />
          {searchQuery ? (
            <Button title="Clear" variant="outline" onPress={() => setSearchQuery('')} />
          ) : null}
        </View>

        {searchResults.length > 0 && (
          <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 8, gap: 6 }}>
            {searchResults.map(({ product }) => {
              const g = product.structured ? (product.grade_id ?? standardId) : product.grade_id;
              const have = getVersionStock(product, g, activeStockLocId);
              return (
                <Pressable
                  key={product.id}
                  onPress={() => {
                    pushProductToGrid(product, { gradeId: g });
                    setSearchQuery('');
                  }}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    paddingVertical: 6,
                    paddingHorizontal: 8,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.border,
                    gap: 8,
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: colors.text, fontWeight: '700' }}>{product.name}</Text>
                    <Text style={styles.muted}>
                      {product.barcode} · On hand: {formatQty(have)} {product.unit}
                    </Text>
                  </View>
                  <Chip label="+ Add Row" active color={kindColor[mode]} onPress={() => pushProductToGrid(product, { gradeId: g })} />
                </Pressable>
              );
            })}
          </View>
        )}

        {showBrowse && (
          <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10 }}>
            <ItemPicker
              products={products}
              dict={recognition.dict}
              onPick={(p) => pushProductToGrid(p)}
            />
          </View>
        )}

        {/* Multi-line paper paste */}
        <View style={{ gap: 6 }}>
          <Text style={styles.muted}>Paste multi-line paper list (one item per line, e.g. `15mmx4x8 KP NS = 5` or `CNP 100x50 : 12`):</Text>
          <TextInput
            style={[styles.input, { minHeight: 84, textAlignVertical: 'top' }]}
            multiline
            placeholder={'Plat besi 8mm x 4ft x 8ft = 5\n15mmx4x8 KP NS = 12'}
            placeholderTextColor={colors.muted}
            value={pasteText}
            onChangeText={setPasteText}
          />
          <View style={styles.row}>
            <Button title="Parse Pasted Lines → Grid" variant="outline" onPress={parsePastedPaper} disabled={!pasteText.trim()} />
            {pasteText ? <Button title="Clear Box" variant="outline" color={colors.muted} onPress={() => setPasteText('')} /> : null}
          </View>
        </View>

        {unmatchedLog.length > 0 && (
          <View style={{ backgroundColor: colors.warnBg, borderRadius: 8, padding: 10, gap: 4 }}>
            <Text style={{ color: colors.warn, fontWeight: '700' }}>
              Unmatched lines ({unmatchedLog.length}) — pick manually via Quick Search above:
            </Text>
            {unmatchedLog.map((u, idx) => (
              <Text key={`${u}-${idx}`} style={{ color: colors.text, fontSize: fs(12) }}>
                • {u}
              </Text>
            ))}
          </View>
        )}
      </Card>

      {/* Full Web Data Grid */}
      <Card style={{ gap: 10 }}>
        <View style={[styles.row, { justifyContent: 'space-between', flexWrap: 'wrap' }]}>
          <Text style={styles.title}>4. Entry Data Grid ({rows.length} row{rows.length === 1 ? '' : 's'})</Text>
          {rows.length > 0 && (
            <Pressable onPress={() => setRows([])} hitSlop={8}>
              <Text style={{ color: colors.out, fontWeight: '700' }}>Clear All Rows</Text>
            </Pressable>
          )}
        </View>

        {rows.length === 0 ? (
          <Text style={styles.muted}>No rows yet. Use Quick Search, Paste Lines, or Import .xlsx / .csv above.</Text>
        ) : (
          <ScrollView horizontal={!isWide} showsHorizontalScrollIndicator>
            <View style={{ minWidth: isWide ? '100%' : 780, gap: 8 }}>
              {/* Table header */}
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  paddingVertical: 8,
                  paddingHorizontal: 10,
                  backgroundColor: colors.bg,
                  borderRadius: 8,
                  gap: 10,
                }}
              >
                <Text style={[styles.label, { width: 28 }]}>#</Text>
                <Text style={[styles.label, { flex: 2.2, minWidth: 200 }]}>Item & Type Switch</Text>
                <Text style={[styles.label, { width: 120 }]}>Grade</Text>
                <Text style={[styles.label, { width: 90, textAlign: 'right' }]}>On Hand</Text>
                <Text style={[styles.label, { width: 150, textAlign: 'center' }]}>
                  {isAdjust ? 'Counted Qty' : 'Move Qty'}
                </Text>
                <Text style={[styles.label, { width: 150 }]}>After / Delta</Text>
                <Text style={[styles.label, { flex: 1, minWidth: 120 }]}>Row Note</Text>
                <Text style={[styles.label, { width: 40, textAlign: 'center' }]}>Del</Text>
              </View>

              {rows.map((row, idx) => {
                const p = row.product;
                const have = getVersionStock(p, row.gradeId, activeStockLocId);
                const parsedQty = Number(row.qty.trim().replace(',', '.'));
                const validNum = row.qty.trim() !== '' && !Number.isNaN(parsedQty);
                const missing =
                  !isAdjust && (mode === 'OUT' || mode === 'TRANSFER') && validNum && parsedQty > have
                    ? parsedQty - have
                    : 0;
                const after = !validNum
                  ? have
                  : isAdjust
                    ? parsedQty
                    : mode === 'IN'
                      ? have + parsedQty
                      : Math.max(0, have - Math.min(have, parsedQty));
                const delta = isAdjust && validNum ? parsedQty - have : null;
                const err = validation.rowErrors.get(row.key);
                const versions = p.structured ? gradeVersions(activeProducts, p, recognition.dict) : [];
                const gradeChoices: (string | null)[] = [
                  ...(versions.some((v) => !v.grade_id) ? [null] : []),
                  ...grades.map((g) => g.id),
                ];

                return (
                  <View
                    key={row.key}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      paddingVertical: 10,
                      paddingHorizontal: 10,
                      borderWidth: 1,
                      borderColor: err ? colors.out : missing > 0 ? colors.warn : colors.border,
                      borderRadius: 10,
                      gap: 10,
                      backgroundColor: colors.card,
                    }}
                  >
                    <Text style={{ width: 28, fontWeight: '700', color: colors.muted }}>{idx + 1}</Text>

                    <View style={{ flex: 2.2, minWidth: 200, gap: 4 }}>
                      <Text style={{ color: colors.text, fontWeight: '700' }}>{rowDisplayName(row)}</Text>
                      <Text style={styles.muted}>
                        {p.barcode} · {p.unit}
                      </Text>
                      {(row.alternatives?.length ?? 0) > 1 && (
                        <View style={styles.chipRow}>
                          {row.alternatives!.slice(0, 4).map((alt) => (
                            <Chip
                              key={alt.product.id}
                              label={alt.product.name}
                              active={familyKey(alt.product) === familyKey(p)}
                              onPress={() =>
                                setRows((prev) =>
                                  prev.map((r) =>
                                    r.key === row.key
                                      ? {
                                          ...r,
                                          product: alt.product,
                                          gradeId: alt.product.structured
                                            ? (r.gradeId ?? alt.product.grade_id ?? standardId)
                                            : alt.product.grade_id,
                                        }
                                      : r,
                                  ),
                                )
                              }
                            />
                          ))}
                        </View>
                      )}
                      {err && <Text style={{ color: colors.out, fontSize: fs(12), fontWeight: '600' }}>{err}</Text>}
                    </View>

                    <View style={{ width: 120 }}>
                      {p.structured && gradeChoices.length > 0 ? (
                        <View style={styles.chipRow}>
                          {gradeChoices.slice(0, 5).map((gid) => (
                            <Chip
                              key={gid ?? 'none'}
                              label={gradeShort(gid, recognition.dict)}
                              active={row.gradeId === gid}
                              onPress={() =>
                                setRows((prev) => prev.map((r) => (r.key === row.key ? { ...r, gradeId: gid } : r)))
                              }
                            />
                          ))}
                        </View>
                      ) : (
                        <Text style={styles.muted}>{gradeShort(row.gradeId, recognition.dict)}</Text>
                      )}
                    </View>

                    <Text style={{ width: 90, textAlign: 'right', color: colors.text, fontWeight: '600' }}>
                      {formatQty(have)}
                    </Text>

                    <View style={{ width: 150, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                      <Pressable
                        onPress={() =>
                          setRows((prev) =>
                            prev.map((r) => {
                              if (r.key !== row.key) return r;
                              const curNum = Number(r.qty.replace(',', '.')) || 0;
                              const nextNum = Math.max(0, curNum - 1);
                              return { ...r, qty: String(nextNum) };
                            }),
                          )
                        }
                        style={{
                          width: 32,
                          height: 36,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: colors.border,
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Text style={{ fontWeight: '800', color: colors.text }}>-</Text>
                      </Pressable>
                      <TextInput
                        style={[styles.input, { flex: 1, textAlign: 'center', paddingVertical: 6 }]}
                        keyboardType="decimal-pad"
                        value={row.qty}
                        onChangeText={(val) =>
                          setRows((prev) => prev.map((r) => (r.key === row.key ? { ...r, qty: val } : r)))
                        }
                      />
                      <Pressable
                        onPress={() =>
                          setRows((prev) =>
                            prev.map((r) => {
                              if (r.key !== row.key) return r;
                              const curNum = Number(r.qty.replace(',', '.')) || 0;
                              return { ...r, qty: String(curNum + 1) };
                            }),
                          )
                        }
                        style={{
                          width: 32,
                          height: 36,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: colors.border,
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Text style={{ fontWeight: '800', color: colors.text }}>+</Text>
                      </Pressable>
                    </View>

                    <View style={{ width: 150, gap: 2 }}>
                      <Text style={{ color: colors.text, fontWeight: '700' }}>
                        After: {formatQty(after)} {p.unit}
                      </Text>
                      {delta != null && (
                        <Text style={{ color: delta >= 0 ? colors.in : colors.out, fontSize: fs(12), fontWeight: '700' }}>
                          {delta >= 0 ? `+${formatQty(delta)}` : formatQty(delta)} {p.unit}
                        </Text>
                      )}
                      {missing > 0 && (
                        <Text style={{ color: colors.warn, fontSize: fs(11), fontWeight: '700' }}>
                          Short +{formatQty(missing)} → Consolidation
                        </Text>
                      )}
                    </View>

                    <TextInput
                      style={[styles.input, { flex: 1, minWidth: 120, paddingVertical: 6 }]}
                      placeholder="Row note..."
                      placeholderTextColor={colors.muted}
                      value={row.rowNote ?? ''}
                      onChangeText={(txt) =>
                        setRows((prev) => prev.map((r) => (r.key === row.key ? { ...r, rowNote: txt } : r)))
                      }
                    />

                    <Pressable
                      onPress={() => setRows((prev) => prev.filter((r) => r.key !== row.key))}
                      style={{ width: 40, alignItems: 'center', paddingVertical: 6 }}
                    >
                      <Text style={{ color: colors.out, fontWeight: '800', fontSize: fs(16) }}>✕</Text>
                    </Pressable>
                  </View>
                );
              })}
            </View>
          </ScrollView>
        )}

        {shortageRowsCount > 0 && (
          <View style={{ backgroundColor: colors.warnBg, borderRadius: 8, padding: 10 }}>
            <Text style={{ color: colors.warn, fontWeight: '700' }}>
              {shortageRowsCount} row{shortageRowsCount === 1 ? '' : 's'} exceed available stock — stock stays ≥ 0 and deficits log automatically to Consolidation.
            </Text>
          </View>
        )}

        <Button
          title={`Post ${validation.validJobs.length} ${MODE_LABELS[mode]} Row${validation.validJobs.length === 1 ? '' : 's'}`}
          color={kindColor[mode]}
          loading={submitting}
          disabled={!rows.length || !!validation.summaryError || noteMissingOnWeb}
          onPress={submitBatch}
        />
      </Card>
    </KeyboardScrollView>
  );
}
