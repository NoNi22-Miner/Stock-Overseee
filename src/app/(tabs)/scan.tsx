import { router, useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  Image,
  LayoutChangeEvent,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { BarcodeScanner } from '../../components/BarcodeScanner';
import { ItemPicker } from '../../components/ItemPicker';
import { KeyboardScrollView } from '../../components/KeyboardView';
import { LocationPicker } from '../../components/LocationPicker';
import { ProofPhotoPicker, type ProofPhotoDraft } from '../../components/ProofPhotoPicker';
import { isRepeatable, RecentMoves, type RecentFilter } from '../../components/RecentMoves';
import { Button, Card, Chip, Field, styles, Text } from '../../components/ui';
import { categoryForMovementKind, submitProofPhoto } from '../../lib/driveSync';
import { pickAndReadImageFile, type PickedImageResult } from '../../lib/imageRead';
import { formatPhotoCode, type JournalDirection } from '../../lib/journalCode';
import { allocateStockJournalCode } from '../../lib/journalSeq';
import { appendWebNote, stripWebNote, webNoteTagForKind } from '../../lib/webNote';
import {
  formatQty,
  listHistory,
  listLocations,
  listMyStock,
  listProducts,
  recordAdjustment,
  stockForProducts,
} from '../../lib/api';
import { useAuth, useMoveAccess, useRole } from '../../lib/auth';
import { formatLocalDate, formatLocalTime, parseLocalDateTimeIso } from '../../lib/docTime';
import { defaultGradeTerm, familyKey, gradeList, gradeName, gradeShort, gradeVersions, mappedGradeId, versionName } from '../../lib/grades';
import { cached, submitScan, useOnline, useQueue } from '../../lib/offline';
import { useRecognition } from '../../lib/recognition';
import {
  allowsDecimals,
  buildCatalogIndex,
  isSure,
  rankItems,
  spellingKey,
  splitName,
  type ItemMatch,
} from '../../lib/recognize';
import { can } from '../../lib/roles';
import { identifyScanItems } from '../../lib/scanItems';
import {
  addCartLine,
  cartLineIdentity,
  mergeOcrHitsToCart,
  validateCartLines,
  type CartAlternative,
  type CartLine,
  type ScanLayer,
} from '../../lib/scanLayers';
import { colors, fs, kindColor } from '../../lib/theme';
import { timeAgo } from '../../lib/time';
import type { Location, MovementKind, MovementRow, Product, StockRow } from '../../lib/types';

const ALL_MODES: { kind: MovementKind; label: string }[] = [
  { kind: 'IN', label: 'Stock In' },
  { kind: 'OUT', label: 'Stock Out' },
  { kind: 'TRANSFER', label: 'Transfer' },
  { kind: 'ADJUST', label: 'Count' },
];

const STEPS: { layer: ScanLayer; label: string }[] = [
  { layer: 1, label: '1. Scan' },
  { layer: 2, label: '2. Qty' },
  { layer: 3, label: '3. Doc' },
  { layer: 4, label: '4. Save' },
];

const MAX_CART = 25;

export default function ScanScreen() {
  const role = useRole();
  const { profile, plan } = useAuth();
  const online = useOnline();
  const queue = useQueue();
  const canUse = useMoveAccess();
  const recognition = useRecognition();

  const modes = useMemo(
    () =>
      ALL_MODES.filter((m) => {
        if (m.kind === 'TRANSFER') return can.transfer(role, profile?.can_transfer);
        if (m.kind === 'ADJUST') return can.adjustStock(role);
        return can.moveStock(role);
      }),
    [role, profile?.can_transfer],
  );

  // Sticky operational setup -------------------------------------------------------------
  const [layer, setLayer] = useState<ScanLayer>(1);
  const [pickedMode, setMode] = useState<MovementKind>('OUT');
  const [fromId, setFromId] = useState<string | null>(null);
  const [toId, setToId] = useState<string | null>(null);
  const [pickedDocType, setDocType] = useState<string>('DO');

  // Catalog & live stock -----------------------------------------------------------------
  const [locations, setLocations] = useState<Location[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [stockRows, setStockRows] = useState<StockRow[]>([]);
  const [fromCache, setFromCache] = useState(false);
  const [syncedAt, setSyncedAt] = useState<string | null>(null);

  // Layer 1: Scan / Lookup ---------------------------------------------------------------
  const [camera, setCamera] = useState(false);
  const [cameraAside, setCameraAside] = useState(false);
  const [picker, setPicker] = useState(false);
  const [code, setCode] = useState('');
  const [readText, setReadText] = useState<string | null>(null);
  const [lookedUp, setLookedUp] = useState<string | null>(null);
  const [matches, setMatches] = useState<ItemMatch[]>([]);
  const [nameGrade, setNameGrade] = useState<string | null>(null);
  const [pickFor, setPickFor] = useState<string | null>(null);
  const [unknownText, setUnknownText] = useState<string | null>(null);
  const [uploadedPhoto, setUploadedPhoto] = useState<{
    uri: string;
    name: string;
    editText: string;
    ocrAvailable: boolean;
  } | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);

  function handlePickedPhoto(picked: PickedImageResult) {
    setCamera(false);
    const combinedLines = picked.barcodes.length
      ? [...picked.barcodes, ...picked.textBlocks.filter((t) => !picked.barcodes.includes(t))]
      : picked.textBlocks;
    setUploadedPhoto({
      uri: picked.uri,
      name: picked.name,
      editText: combinedLines.join('\n'),
      ocrAvailable: picked.ocrAvailable,
    });
    setPhotoError(null);
    if (picked.barcodes.length > 0) {
      setReadText(null);
      setCode(picked.barcodes[0]);
      findText([picked.barcodes[0]]);
    } else if (picked.textBlocks.length > 0) {
      setReadText(picked.textBlocks.join(' / '));
      setCode('');
      findText(picked.textBlocks);
    } else {
      setReadText(null);
      setUnknownText(
        picked.ocrAvailable
          ? 'No readable barcode or text detected in photo — edit lines below and tap Match Photo Text.'
          : 'Photo loaded. On web/desktop, type Size + Label or Item Name below and tap Match Photo Text.'
      );
    }
  }

  async function pickPhotoFromStorage() {
    setPhotoBusy(true);
    setPhotoError(null);
    try {
      const picked = await pickAndReadImageFile({ fastMode: recognition.config.fast_ocr });
      if (picked) handlePickedPhoto(picked);
    } catch (e) {
      setPhotoError((e as Error).message || 'Could not read photo from storage.');
    } finally {
      setPhotoBusy(false);
    }
  }

  function matchUploadedPhotoText() {
    if (!uploadedPhoto) return;
    const lines = uploadedPhoto.editText
      .split(/[\r\n]+/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) {
      setPhotoError('Type at least one Size + Label, barcode, or item line to match.');
      return;
    }
    setPhotoError(null);
    setReadText(lines.join(' / '));
    setCode(lines.length === 1 ? lines[0] : '');
    findText(lines);
  }

  // Layer 2: Cart (1 or several items + quantities) --------------------------------------
  const [cart, setCart] = useState<CartLine[]>([]);
  const [lineErrors, setLineErrors] = useState<Map<string, string>>(new Map());

  // Layer 3: Document Data (Date, Time, Number, Customer/Container, Proof Photos, Note) --
  const [docDate, setDocDate] = useState(() => formatLocalDate());
  const [docTime, setDocTime] = useState(() => formatLocalTime());
  const [docNumber, setDocNumber] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [containerNumber, setContainerNumber] = useState('');
  const [proofPhotos, setProofPhotos] = useState<ProofPhotoDraft[]>([]);
  const [note, setNote] = useState('');

  // Feedback & layout --------------------------------------------------------------------
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [width, setWidth] = useState(0);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);

  // Recent moves -------------------------------------------------------------------------
  const [recent, setRecent] = useState<MovementRow[]>([]);
  const [recentFilter, setRecentFilter] = useState<RecentFilter>('all');
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentFromCache, setRecentFromCache] = useState(false);

  const docType = useMemo(
    () => (recognition.docTypes.includes(pickedDocType) ? pickedDocType : (recognition.docTypes[0] ?? 'DO')),
    [pickedDocType, recognition.docTypes],
  );

  const mode = useMemo(
    () => (!modes.length || modes.some((m) => m.kind === pickedMode) ? pickedMode : modes[0].kind),
    [modes, pickedMode],
  );

  const { reload: reloadRecognition } = recognition;

  const loadStock = useCallback(() => {
    return cached('stock', listMyStock)
      .then((r) => {
        setStockRows(r.value);
        setFromCache(r.fromCache);
        setSyncedAt(r.at);
      })
      .catch(() => {});
  }, []);

  const loadRecent = useCallback(() => {
    setRecentLoading(true);
    cached('history', () => listHistory({ limit: 35 }))
      .then((r) => {
        setRecent(r.value);
        setRecentFromCache(r.fromCache);
      })
      .catch(() => {})
      .finally(() => setRecentLoading(false));
  }, []);

  useFocusEffect(
    useCallback(() => {
      cached('locations', () => listLocations())
        .then((r) => {
          setLocations(r.value);
          const usable = r.value.filter((l) => canUse(l.id));
          setFromId((cur) => (cur && usable.some((l) => l.id === cur) ? cur : (usable[0]?.id ?? null)));
          setToId((cur) =>
            cur && r.value.some((l) => l.id === cur) ? cur : (usable[1]?.id ?? usable[0]?.id ?? r.value[0]?.id ?? null),
          );
        })
        .catch(() => {});
      cached('products', () => listProducts())
        .then((r) => setProducts(r.value))
        .catch(() => {});
      loadStock();
      loadRecent();
      reloadRecognition().catch(() => {});
    }, [canUse, loadStock, loadRecent, reloadRecognition]),
  );

  // Derived helpers ----------------------------------------------------------------------
  const catalogIndex = useMemo(() => buildCatalogIndex(products), [products]);
  const grades = useMemo(() => gradeList(recognition.data.terms), [recognition.data.terms]);
  const standard = useMemo(
    () => defaultGradeTerm(recognition.data.terms, recognition.data.defaultGradeId),
    [recognition.data.terms, recognition.data.defaultGradeId],
  );
  const standardId = standard?.id ?? null;

  const mine = useMemo(() => locations.filter((l) => canUse(l.id)), [locations, canUse]);
  const isAdjust = mode === 'ADJUST';
  const usesFrom = mode === 'OUT' || mode === 'TRANSFER' || isAdjust;
  const usesTo = mode === 'IN' || mode === 'TRANSFER';
  const fromLoc = locations.find((l) => l.id === fromId) ?? null;
  const toLoc = locations.find((l) => l.id === toId) ?? null;

  const findVersion = useCallback(
    (p: Product, g: string | null) => {
      if (!p.structured) return p;
      const key = familyKey(p);
      return products.find((x) => x.is_active && x.grade_id === g && familyKey(x) === key) ?? null;
    },
    [products],
  );

  const versionStock = useCallback(
    (p: Product, grade: string | null, locId: string | null) => {
      if (!locId) return 0;
      const v = findVersion(p, grade);
      const key = familyKey(p);
      const saved = v ? (stockRows.find((s) => s.product_id === v.id && s.location_id === locId)?.qty ?? 0) : 0;
      const waiting = queue
        .filter((q) => {
          if (q.status !== 'pending') return false;
          if (v && q.product_id === v.id) return true;
          const qp = products.find((x) => x.id === q.product_id);
          return !!qp && familyKey(qp) === key && (q.pick_grade ? q.grade_id === grade : qp.grade_id === grade);
        })
        .reduce(
          (acc, q) => acc + (q.to_id === locId && q.kind === 'IN' ? q.qty : 0) - (q.from_id === locId ? q.qty : 0),
          0,
        );
      return saved + waiting;
    },
    [findVersion, products, queue, stockRows],
  );

  const stockTotalMap = useMemo(() => {
    const totals = new Map<string, number>();
    for (const row of stockRows) {
      totals.set(row.product_id, (totals.get(row.product_id) ?? 0) + row.qty);
    }
    return totals;
  }, [stockRows]);

  const pickerStockQty = useCallback((pid: string) => stockTotalMap.get(pid) ?? 0, [stockTotalMap]);

  const refreshProductsStock = useCallback((ids: string[]) => {
    const cleanIds = [...new Set(ids.filter(Boolean))];
    if (!cleanIds.length) return;
    stockForProducts(cleanIds)
      .then((fresh) => {
        setStockRows((prev) => [...prev.filter((s) => !cleanIds.includes(s.product_id)), ...fresh]);
      })
      .catch(() => {});
  }, []);

  const lineDisplayName = useCallback(
    (line: CartLine) => {
      const p = line.product;
      const v = findVersion(p, line.gradeId);
      if (p.structured && grades.length > 0) {
        return v?.name ?? versionName(p, line.gradeId, recognition.dict);
      }
      return v?.name ?? p.name;
    },
    [findVersion, grades.length, recognition.dict],
  );

  const anySpecialGrade = useMemo(
    () =>
      cart.some((line) => line.product.structured && grades.length > 0 && !!standardId && line.gradeId !== standardId),
    [cart, grades.length, standardId],
  );

  const validation = useMemo(
    () =>
      validateCartLines({
        lines: cart,
        mode,
        online,
        fromId,
        toId,
        getStock: versionStock,
        getName: lineDisplayName,
      }),
    [cart, mode, online, fromId, toId, versionStock, lineDisplayName],
  );

  const parsedDocAtIso = useMemo(() => parseLocalDateTimeIso(docDate, docTime), [docDate, docTime]);

  const stampNow = useCallback(() => {
    const now = new Date();
    setDocDate(formatLocalDate(now));
    setDocTime(formatLocalTime(now));
  }, []);

  // Mode / Cart manipulation -------------------------------------------------------------
  function chooseMode(nextMode: MovementKind) {
    setMode(nextMode);
    if (nextMode === 'IN' && !canUse(toId)) setToId(mine[0]?.id ?? null);
    if (nextMode === 'ADJUST' && cart.length > 1) {
      setCart((prev) => prev.slice(0, 1));
    }
    setLineErrors(new Map());
  }

  function addItemToCart(
    p: Product,
    opts?: {
      grade?: string | null;
      learnFromText?: string | null;
      alternatives?: CartAlternative[];
      advanceIfAdjust?: boolean;
      defaultQty?: string;
    },
  ) {
    if (opts?.learnFromText && !/[\r\n]/.test(opts.learnFromText) && spellingKey(opts.learnFromText).length <= 95) {
      recognition.learn(opts.learnFromText, p.id);
    }
    const rawGrade = opts?.grade !== undefined ? opts.grade : nameGrade;
    const resolvedGrade = !p.structured ? p.grade_id : (rawGrade ?? p.grade_id ?? standardId);
    const v = findVersion(p, resolvedGrade);
    const qtyVal =
      opts?.defaultQty ?? (isAdjust ? formatQty(versionStock(p, resolvedGrade, fromId)) : '1');

    if (isAdjust) {
      setCart([
        {
          key: `${cartLineIdentity(p, resolvedGrade)}|adj|${Date.now()}`,
          product: p,
          gradeId: resolvedGrade,
          qty: qtyVal,
          alternatives: opts?.alternatives,
        },
      ]);
      setLineErrors(new Map());
      setLayer(2);
    } else {
      const { next, added, duplicate } = addCartLine(
        cart,
        {
          product: p,
          gradeId: resolvedGrade,
          qty: qtyVal,
          alternatives: opts?.alternatives,
        },
        MAX_CART,
      );
      if (added) {
        setCart(next);
        setLineErrors(new Map());
        setMessage({ ok: true, text: `Added to list: ${v?.name ?? p.name}` });
      } else if (duplicate) {
        setMessage({ ok: true, text: `${v?.name ?? p.name} is already on the list.` });
      } else {
        setMessage({ ok: false, text: `List limit is ${MAX_CART} items.` });
      }
    }

    setCode('');
    setMatches([]);
    setPickFor(null);
    setUnknownText(null);
    setPicker(false);
    refreshProductsStock([p.id, v?.id ?? '']);
  }

  // Scanner / Search lookup --------------------------------------------------------------
  function findText(rawBlocks: string[]) {
    const blocks = rawBlocks.map((s) => s.trim()).filter(Boolean);
    if (!blocks.length) return;
    const text = blocks.join('\n');
    const ruleOpts = { config: recognition.config, index: catalogIndex };
    const singleLine = blocks.length === 1 && !text.includes('\n');
    setLookedUp(text);
    setMessage(null);
    setLineErrors(new Map());

    const activeList = products.filter((p) => p.is_active);
    const hits = identifyScanItems(blocks, activeList, recognition.dict, recognition.learned, ruleOpts);
    const strongHits = hits.filter((h) => h.learned || h.sure || h.score >= 0.86);

    // Multi-line Delivery Order scan (>=2 strong hits) jumps straight into Layer 2 for Qty entry
    if (!isAdjust && (hits.length > 1 || (!singleLine && strongHits.length > 0))) {
      const merged = mergeOcrHitsToCart(
        cart,
        hits.map((h) => ({
          product: h.product,
          gradeId: h.gradeId ?? (h.product.structured ? (h.product.grade_id ?? standardId) : h.product.grade_id),
          alternatives: (h.alternatives ?? []).slice(0, 6).map((a) => ({ product: a.product, score: a.score })),
        })),
        false,
        MAX_CART,
      );
      setCart(merged);
      setMatches([]);
      setPickFor(null);
      setUnknownText(null);
      setLayer(2);
      const ids: string[] = [];
      for (const h of hits) {
        ids.push(h.product.id);
        const gv = findVersion(h.product, h.gradeId);
        if (gv) ids.push(gv.id);
      }
      refreshProductsStock(ids);
      setMessage({
        ok: true,
        text: `Added ${hits.length} item${hits.length === 1 ? '' : 's'} from scan. Enter quantities below.`,
      });
      return;
    }

    const parts = splitName(text, recognition.dict, true);
    setNameGrade(mappedGradeId(parts, recognition.dict));

    if (hits.length === 1) {
      const hit = hits[0];
      const alts: CartAlternative[] = [];
      const seenFam = new Set<string>();
      for (const m of hit.alternatives ?? []) {
        const fk = familyKey(m.product);
        if (!seenFam.has(fk)) {
          seenFam.add(fk);
          alts.push({ product: m.product, score: m.score });
        }
      }
      if (hit.sure && alts.length <= 1) {
        addItemToCart(hit.product, {
          grade: hit.gradeId,
          alternatives: alts,
          defaultQty: isAdjust ? undefined : '1',
        });
        return;
      }
      if (recognition.config.auto_pick_single && hit.sure && isSure(hit.alternatives ?? [])) {
        addItemToCart(hit.product, {
          grade: hit.gradeId,
          alternatives: alts,
          defaultQty: isAdjust ? undefined : '1',
        });
        return;
      }
      setMatches(hit.alternatives?.slice(0, 8) ?? [{ product: hit.product, score: hit.score }]);
      setPickFor(alts.filter((a) => a.score >= 0.78).length < 2 && singleLine ? text : null);
      setUnknownText(null);
      refreshProductsStock(alts.map((a) => a.product.id));
      return;
    }

    // Fallback search when fewer than threshold matches
    const seen = new Set<string>();
    const found = rankItems(blocks, activeList, recognition.dict, recognition.learned, 12, ruleOpts)
      .filter((m) => !seen.has(familyKey(m.product)) && !!seen.add(familyKey(m.product)))
      .slice(0, 8);
    setMatches(found);

    if (recognition.config.auto_pick_single && isSure(found)) {
      addItemToCart(found[0].product, { grade: mappedGradeId(parts, recognition.dict) });
    } else {
      setPickFor(found.length && found.filter((m) => m.score >= 0.78).length < 2 && singleLine ? text : null);
      setUnknownText(found.length ? null : text);
      refreshProductsStock(found.map((f) => f.product.id));
    }
  }

  // Layer 2 mutations --------------------------------------------------------------------
  function stepCartQty(key: string, delta: number) {
    setLineErrors((prev) => {
      if (!prev.has(key)) return prev;
      const copy = new Map(prev);
      copy.delete(key);
      return copy;
    });
    setCart((rows) =>
      rows.map((r) => {
        if (r.key !== key) return r;
        const n = Number(r.qty.replace(',', '.')) || 0;
        const next = Math.max(0, n + delta);
        const text = allowsDecimals(r.product.unit) ? String(Math.round(next * 1000) / 1000) : String(next);
        return { ...r, qty: next === 0 && !isAdjust ? '' : text };
      }),
    );
  }

  function setCartQty(key: string, qtyText: string) {
    setLineErrors((prev) => {
      if (!prev.has(key)) return prev;
      const copy = new Map(prev);
      copy.delete(key);
      return copy;
    });
    setCart((rows) => rows.map((r) => (r.key === key ? { ...r, qty: qtyText } : r)));
  }

  function setCartGrade(key: string, nextGrade: string | null) {
    setLineErrors(new Map());
    setCart((rows) =>
      rows.map((r) => {
        if (r.key !== key) return r;
        const nextQty = isAdjust ? formatQty(versionStock(r.product, nextGrade, fromId)) : r.qty;
        return { ...r, gradeId: nextGrade, qty: nextQty };
      }),
    );
  }

  function swapCartType(key: string, nextProduct: Product) {
    setLineErrors(new Map());
    setCart((rows) =>
      rows.map((r) => {
        if (r.key !== key) return r;
        const g = nextProduct.structured ? (r.gradeId ?? nextProduct.grade_id ?? standardId) : nextProduct.grade_id;
        return { ...r, product: nextProduct, gradeId: g };
      }),
    );
    refreshProductsStock([nextProduct.id]);
  }

  function removeCartLine(key: string) {
    setCart((rows) => {
      const next = rows.filter((r) => r.key !== key);
      if (next.length === 0) setLayer(1);
      return next;
    });
  }

  // Step Navigation ----------------------------------------------------------------------
  function goToLayer3() {
    setLineErrors(validation.lineErrors);
    if (validation.bannerError) {
      setMessage({ ok: false, text: validation.bannerError });
      return;
    }
    setMessage(null);
    if (!docDate.trim() || !docTime.trim()) stampNow();
    setLayer(3);
  }

  function goToLayer4() {
    if (!parsedDocAtIso) {
      setMessage({ ok: false, text: 'Enter valid Date (YYYY-MM-DD) and Time (HH:mm).' });
      return;
    }
    if (Platform.OS === 'web' && !note.trim()) {
      setMessage({
        ok: false,
        text: `Enter a paper note or tap a quick reason below (saved as "${webNoteTagForKind(mode)}").`,
      });
      return;
    }
    if (validation.bannerError) {
      setLineErrors(validation.lineErrors);
      setMessage({ ok: false, text: validation.bannerError });
      setLayer(2);
      return;
    }
    setMessage(null);
    setLayer(4);
  }

  // Layer 4 Commit -----------------------------------------------------------------------
  async function commitAll() {
    if (!parsedDocAtIso) {
      setMessage({ ok: false, text: 'Invalid Date or Time in Step 3.' });
      setLayer(3);
      return;
    }
    if (Platform.OS === 'web' && !note.trim()) {
      setMessage({
        ok: false,
        text: `Enter a paper note dictating ${mode === 'ADJUST' ? 'Adjust' : mode === 'IN' ? 'Input' : mode === 'OUT' ? 'Output' : 'Transfer'} before saving.`,
      });
      setLayer(3);
      return;
    }
    if (validation.bannerError || !validation.jobs.length) {
      setLineErrors(validation.lineErrors);
      setMessage({ ok: false, text: validation.bannerError ?? 'No valid quantities to save.' });
      setLayer(2);
      return;
    }

    setBusy(true);
    const cleanDocType = docType.trim().toUpperCase() || null;
    const cleanDocNum = docNumber.trim() || null;
    const cleanCustomer = customerName.trim() || null;
    const cleanContainer = containerNumber.trim() || null;
    const docTag = cleanDocNum ? `${cleanDocType ?? ''} ${cleanDocNum}`.trim() : cleanDocType;

    let batchJournalCode = '';
    if (profile?.id) {
      try {
        const alloc = await allocateStockJournalCode({
          userId: profile.id,
          profile,
          date: parsedDocAtIso,
        });
        batchJournalCode = alloc.journalCode;
      } catch {
        batchJournalCode = '';
      }
    }

    const okTexts: string[] = [];
    const failedKeys = new Map<string, string>();
    let madeNewVersion = false;
    let firstMovementId: number | null = null;
    let firstTransferId: string | null = null;
    let firstItemSummary = '';
    let firstQty = 0;
    let firstUnit = '';

    for (const job of validation.jobs) {
      const p = job.line.product;
      const g = job.line.gradeId;
      const showGrades = p.structured && grades.length > 0;
      const v = findVersion(p, g);
      const itemName = lineDisplayName(job.line);
      if (showGrades && !v) madeNewVersion = true;

      try {
        if (isAdjust) {
          const adjRes = await recordAdjustment({
            productId: showGrades ? p.id : (v?.id ?? p.id),
            locationId: fromId!,
            newQty: job.qty,
            note,
            grade: showGrades ? { id: g } : undefined,
            docType: cleanDocType,
            docNumber: cleanDocNum,
            docAt: parsedDocAtIso,
            journalCode: batchJournalCode || null,
            containerNumber: cleanContainer,
            customerName: cleanCustomer,
          });
          if (firstMovementId == null && adjRes.id != null) firstMovementId = adjRes.id;
          if (!firstItemSummary) {
            firstItemSummary = itemName;
            firstQty = job.qty;
            firstUnit = p.unit;
          }
          okTexts.push(`${itemName}: ${formatQty(job.have)} → ${formatQty(job.qty)} ${p.unit}`);
        } else {
          const sent = await submitScan({
            kind: mode,
            product_id: showGrades ? p.id : (v?.id ?? p.id),
            product_name: itemName,
            ...(showGrades ? { pick_grade: true, grade_id: g } : {}),
            unit: p.unit,
            qty: job.qty,
            from_id: usesFrom ? fromId : null,
            to_id: usesTo ? toId : null,
            from_code: usesFrom ? (fromLoc?.code ?? null) : null,
            to_code: usesTo ? (toLoc?.code ?? null) : null,
            note,
            doc_type: cleanDocType,
            doc_number: cleanDocNum,
            doc_at: parsedDocAtIso,
            journal_code: batchJournalCode || null,
            container_number: cleanContainer,
            customer_name: cleanCustomer,
            scanned_at: parsedDocAtIso,
          });
          if (firstMovementId == null && sent.movementId != null) firstMovementId = sent.movementId;
          if (firstTransferId == null && sent.transferId != null) firstTransferId = sent.transferId;
          if (!firstItemSummary) {
            firstItemSummary = itemName;
            firstQty = job.qty;
            firstUnit = p.unit;
          }
          const shortInfo =
            job.missing > 0 ? ` (missing ${formatQty(job.missing)} logged to Consolidation)` : '';
          okTexts.push(
            `${itemName}: ${formatQty(job.qty)} ${p.unit}${sent.queued ? ' [queued offline]' : ''}${shortInfo}`,
          );
        }
      } catch (e) {
        failedKeys.set(job.line.key, (e as Error).message);
      }
    }

    // Attach optional Proof Photos non-blocking into Drive + drive_media on mobile only (Web is paper-only).
    const driveNotes: string[] = [];
    if (Platform.OS !== 'web' && proofPhotos.length > 0 && okTexts.length > 0 && batchJournalCode) {
      const cat = categoryForMovementKind(mode);
      const dir: JournalDirection = mode;
      const locId = usesFrom ? fromId : toId;
      for (let i = 0; i < proofPhotos.length; i++) {
        const ph = proofPhotos[i];
        const photoCode = formatPhotoCode(batchJournalCode, i + 1);
        try {
          const res = await submitProofPhoto({
            uri: ph.uri,
            locationId: locId ?? null,
            journalCode: batchJournalCode,
            photoCode,
            index: i + 1,
            category: cat,
            direction: dir,
            phase: 'doc',
            customerName: cleanCustomer,
            containerNumber: cleanContainer,
            itemName: firstItemSummary || cleanDocType || 'Scan Proof',
            qty: validation.jobs.length === 1 ? firstQty : null,
            unit: validation.jobs.length === 1 ? firstUnit : null,
            movementId: firstMovementId,
            transferId: firstTransferId,
            docType: cleanDocType,
            docNumber: cleanDocNum,
            capturedAt: ph.capturedAt,
            note: note.trim() || null,
          });
          driveNotes.push(`${photoCode} (${res.status})`);
        } catch {
          driveNotes.push(`${photoCode} (queued)`);
        }
      }
    }

    setBusy(false);

    if (failedKeys.size === 0) {
      const extraTag = [docTag, batchJournalCode].filter(Boolean).join(' · ');
      const photoSummary = driveNotes.length ? `\nProof photos: ${driveNotes.join(', ')}` : '';
      setMessage({
        ok: true,
        text: `Saved${extraTag ? ` [${extraTag}]` : ''} · ${docDate} ${docTime}:\n${okTexts.join('\n')}${photoSummary}`,
      });
      setCart([]);
      setDocNumber('');
      setCustomerName('');
      setContainerNumber('');
      setProofPhotos([]);
      setNote('');
      setCode('');
      setLookedUp(null);
      setReadText(null);
      setMatches([]);
      setPickFor(null);
      setUnknownText(null);
      setLineErrors(new Map());
      stampNow();
      setLayer(1);
    } else {
      // Keep only lines that failed so nothing can be double-committed
      setCart((rows) => rows.filter((r) => failedKeys.has(r.key)));
      setLineErrors(failedKeys);
      const errLines = [...failedKeys.values()];
      setMessage({
        ok: false,
        text: `${okTexts.length ? `Saved ${okTexts.length} item(s). ` : ''}Failed: ${errLines[0]}`,
      });
      setLayer(2);
    }

    loadStock().catch(() => {});
    loadRecent();
    if (madeNewVersion || note.trim()) {
      cached('products', listProducts)
        .then((r) => setProducts(r.value))
        .catch(() => {});
    }
  }

  // Recent moves integration -------------------------------------------------------------
  function useMove(m: MovementRow) {
    const p = products.find((x) => x.id === m.product_id);
    if (!p) {
      setMessage({ ok: false, text: `${m.product_name} is no longer active.` });
      return;
    }
    const locOk =
      isRepeatable(m) &&
      modes.some((x) => x.kind === m.kind) &&
      (m.kind === 'IN'
        ? canUse(m.to_location_id)
        : m.kind === 'OUT'
          ? canUse(m.from_location_id)
          : canUse(m.from_location_id) && locations.some((l) => l.id === m.to_location_id));

    if (locOk) {
      setMode(m.kind);
      if (m.from_location_id) setFromId(m.from_location_id);
      if (m.to_location_id) setToId(m.to_location_id);
    }
    if (m.doc_type && recognition.docTypes.includes(m.doc_type)) setDocType(m.doc_type);
    setDocNumber(m.doc_number ?? '');
    setNote(stripWebNote(m.note));
    stampNow();
    setCart([
      {
        key: `${cartLineIdentity(p, p.grade_id)}|recent|${Date.now()}`,
        product: p,
        gradeId: p.grade_id,
        qty: formatQty(m.qty),
      },
    ]);
    setLineErrors(new Map());
    setMessage({ ok: true, text: `Loaded ${m.product_name} into Step 2.` });
    refreshProductsStock([p.id]);
    setLayer(2);
  }

  async function repeatMove(m: MovementRow) {
    if (!isRepeatable(m) || !modes.some((x) => x.kind === m.kind)) return;
    if (m.kind === 'IN' && !canUse(m.to_location_id)) return;
    if (m.kind === 'OUT' && !canUse(m.from_location_id)) return;
    if (m.kind === 'TRANSFER' && (!canUse(m.from_location_id) || !locations.some((l) => l.id === m.to_location_id))) return;

    setBusy(true);
    try {
      const nowIso = new Date().toISOString();
      const useDocType = m.doc_type || docType || null;
      const { queued } = await submitScan({
        kind: m.kind as 'IN' | 'OUT' | 'TRANSFER',
        product_id: m.product_id,
        product_name: m.product_name,
        unit: m.unit,
        qty: m.qty,
        from_id: m.from_location_id,
        to_id: m.to_location_id,
        from_code: m.from_code,
        to_code: m.to_code,
        note: stripWebNote(m.note),
        doc_type: useDocType,
        doc_number: m.doc_number ?? null,
        doc_at: nowIso,
        scanned_at: nowIso,
      });
      setMessage({
        ok: true,
        text: `Repeated: ${m.product_name} · ${formatQty(m.qty)} ${m.unit}${useDocType ? ` [${useDocType}]` : ''}${queued ? ' (queued)' : ''}`,
      });
      loadStock().catch(() => {});
      loadRecent();
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  // Layout responsiveness ----------------------------------------------------------------
  const splitCamera = cameraAside && width >= 700;
  const sideBySide = !splitCamera && width >= 820;
  const pendingCount = queue.filter((q) => q.status === 'pending').length;
  const failedCount = queue.filter((q) => q.status === 'failed').length;
  const myIdSet = new Set(mine.map((l) => l.id));
  const recentRows =
    recentFilter === 'mine'
      ? recent.filter((m) => (profile?.id ? m.created_by === profile.id : false))
      : recent.filter(
          (m) =>
            (m.from_location_id && myIdSet.has(m.from_location_id)) ||
            (m.to_location_id && myIdSet.has(m.to_location_id)),
        );

  const recentPanel = (
    <RecentMoves
      rows={recentRows}
      queued={queue}
      filter={recentFilter}
      onFilter={setRecentFilter}
      onUse={useMove}
      onRepeat={repeatMove}
      onRefresh={loadRecent}
      loading={recentLoading}
      offline={recentFromCache}
    />
  );

  const routeLabel = isAdjust
    ? `Count at ${fromLoc?.code ?? '?'}`
    : mode === 'IN'
      ? `Stock In → ${toLoc?.code ?? '?'}`
      : mode === 'OUT'
        ? `Stock Out ← ${fromLoc?.code ?? '?'}`
        : `Transfer ${fromLoc?.code ?? '?'} → ${toLoc?.code ?? '?'}`;

  const docRuleHint =
    recognition.config.match_mode === 'size_label'
      ? 'Rule: Size + Label (fast match · picks type on ties)'
      : recognition.config.match_mode === 'balanced'
        ? 'Rule: Balanced matching'
        : 'Rule: Full strict match';

  return (
    <View
      style={[styles.screen, (splitCamera || sideBySide) && { flexDirection: 'row' }]}
      onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
    >
      {splitCamera && (
        <View style={{ flex: 1.15, minWidth: 0, backgroundColor: '#000' }}>
          <BarcodeScanner
            embedded
            visible
            initialMode="words"
            fastMode={recognition.config.fast_ocr}
            onClose={() => setCameraAside(false)}
            onScanned={(c) => {
              setReadText(null);
              setCode(c);
              findText([c]);
            }}
            onText={(blocks) => {
              setReadText(blocks.join(' / '));
              setCode('');
              findText(blocks);
            }}
            onPickedPhoto={handlePickedPhoto}
          />
        </View>
      )}

      <View style={{ flex: 1, minWidth: 0 }}>
        <KeyboardScrollView
          ref={scrollRef}
          style={styles.screen}
          contentContainerStyle={[styles.pad, { paddingBottom: 60 }]}
          keyboardDismissMode="on-drag"
        >
          {/* Connectivity / Sync notices */}
          {(!online || fromCache) && (
            <Card style={{ borderColor: colors.warn, backgroundColor: colors.warnBg }}>
              <Text style={{ color: colors.text, fontWeight: '700' }}>
                {online ? 'Showing offline cache' : 'Offline mode'}
              </Text>
              <Text style={styles.muted}>
                Moves stay queued on this phone and sync automatically.{syncedAt ? ` Cached ${timeAgo(syncedAt)}.` : ''}
              </Text>
            </Card>
          )}
          {(pendingCount > 0 || failedCount > 0) && (
            <Pressable onPress={() => router.push('/queue')}>
              <Card style={{ borderColor: failedCount ? colors.out : colors.primary }}>
                <Text style={{ color: colors.text, fontWeight: '700' }}>
                  {pendingCount ? `${pendingCount} waiting to sync` : ''}
                  {pendingCount && failedCount ? ' · ' : ''}
                  {failedCount ? `${failedCount} need attention` : ''} — Tap to view
                </Text>
              </Card>
            </Pressable>
          )}

          {/* Setup & Sticky Doc Type Panel */}
          <Card style={{ gap: 10 }}>
            <View style={styles.chipRow}>
              {modes.map((m) => (
                <Chip
                  key={m.kind}
                  label={m.label}
                  active={mode === m.kind}
                  color={kindColor[m.kind]}
                  onPress={() => chooseMode(m.kind)}
                />
              ))}
            </View>

            {usesFrom && (
              <LocationPicker
                label={isAdjust ? 'Location to count' : mode === 'TRANSFER' ? 'From' : 'Take out of'}
                locations={mine}
                value={fromId}
                onChange={setFromId}
              />
            )}
            {usesTo && (
              <LocationPicker
                label={mode === 'TRANSFER' ? 'To' : 'Put into'}
                locations={mode === 'TRANSFER' ? locations : mine}
                value={toId}
                onChange={setToId}
                exclude={mode === 'TRANSFER' ? fromId : null}
              />
            )}

            <View style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 8, gap: 6 }}>
              <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
                <Text style={styles.label}>Doc Type = {docType}</Text>
                <Pressable onPress={() => router.push('/recognition')} hitSlop={8}>
                  <Text style={{ color: colors.primary, fontWeight: '700', fontSize: fs(12) }}>Adjust types ⚙</Text>
                </Pressable>
              </View>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
                {recognition.docTypes.map((dt) => (
                  <Chip
                    key={dt}
                    label={dt}
                    active={docType === dt}
                    color={colors.primary}
                    onPress={() => setDocType(dt)}
                  />
                ))}
              </ScrollView>
            </View>
          </Card>

          {/* 4-Layer Breadcrumb Stepper */}
          <View style={localStyles.stepperRow}>
            {STEPS.map((s) => {
              const active = layer === s.layer;
              const disabled =
                (s.layer === 2 && cart.length === 0) ||
                (s.layer === 3 && cart.length === 0) ||
                (s.layer === 4 && (cart.length === 0 || !!validation.bannerError || !parsedDocAtIso));
              const badge = s.layer === 2 && cart.length > 0 ? ` (${cart.length})` : '';
              return (
                <Pressable
                  key={s.layer}
                  disabled={disabled}
                  onPress={() => {
                    setMessage(null);
                    setLayer(s.layer);
                  }}
                  style={[
                    localStyles.stepPill,
                    active && { backgroundColor: colors.primary, borderColor: colors.primary },
                    disabled && { opacity: 0.4 },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? colors.primaryText : colors.text,
                      fontWeight: active ? '800' : '700',
                      fontSize: fs(12),
                      textAlign: 'center',
                    }}
                    numberOfLines={1}
                  >
                    {s.label}
                    {badge}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {message && (
            <Card
              style={{
                backgroundColor: colors.card,
                borderColor: message.ok ? colors.in : colors.out,
                borderLeftWidth: 5,
              }}
            >
              <Text style={{ color: message.ok ? colors.in : colors.out, fontWeight: '700' }}>{message.text}</Text>
            </Card>
          )}

          {/* ===================== LAYER 1: SCAN / ADD ITEMS ===================== */}
          {layer === 1 && (
            <View style={{ gap: 12 }}>
              <Card style={{ gap: 10 }}>
                <Text style={styles.title}>
                  {Platform.OS === 'web' ? 'Step 1 · Paper Data Entry (Web)' : 'Step 1 · Scan or Search Item(s)'}
                </Text>
                <Text style={styles.muted}>
                  {Platform.OS === 'web'
                    ? `Paper-only browser mode (no visual proof photos). Search by Size & Label, browse catalog, or use Multi-Row Batch Entry for ${docType}.`
                    : `Scan 1 or several items, upload a PNG/photo from storage, or search by Size & Label — they go to your ${docType} list below.`}
                </Text>

                <View style={[styles.row, { flexWrap: 'wrap' }]}>
                  {Platform.OS !== 'web' &&
                    (splitCamera ? (
                      <Button
                        title="Hide camera"
                        variant="outline"
                        color={kindColor[mode]}
                        onPress={() => setCameraAside(false)}
                        style={{ flex: 1 }}
                      />
                    ) : width >= 700 ? (
                      <Button
                        title="Open side camera"
                        color={kindColor[mode]}
                        onPress={() => setCameraAside(true)}
                        style={{ flex: 1 }}
                      />
                    ) : (
                      <Button
                        title="Scan camera (Code / OCR)"
                        color={kindColor[mode]}
                        onPress={() => setCamera(true)}
                        style={{ flex: 1 }}
                      />
                    ))}
                  {Platform.OS === 'web' && (
                    <Button
                      title="📋 Batch Paper Grid (IN / OUT / Adjust)"
                      color={colors.primary}
                      onPress={() => router.push('/paper-entry')}
                      style={{ flex: 1 }}
                    />
                  )}
                  <Button
                    title={photoBusy ? 'Reading...' : 'PNG / Photo'}
                    variant="outline"
                    onPress={pickPhotoFromStorage}
                    loading={photoBusy}
                  />
                  <Button
                    title={picker ? 'Hide catalog' : 'Browse'}
                    variant="outline"
                    onPress={() => setPicker((v) => !v)}
                  />
                </View>

                <View style={styles.row}>
                  <TextInput
                    style={[styles.input, { flex: 1 }]}
                    placeholder="Size + Label, item name, or barcode"
                    placeholderTextColor={colors.muted}
                    value={code}
                    onChangeText={(t) => {
                      setCode(t);
                      setPickFor(null);
                      setUnknownText(null);
                    }}
                    onSubmitEditing={() => findText([code])}
                    autoCapitalize="characters"
                    returnKeyType="search"
                  />
                  <Button title="Find" onPress={() => findText([code])} disabled={!code.trim()} />
                </View>
                <Text style={styles.muted}>{docRuleHint}</Text>

                {photoError && <Text style={[styles.muted, { color: colors.out }]}>{photoError}</Text>}

                {uploadedPhoto && (
                  <View
                    style={{
                      borderWidth: 1,
                      borderColor: colors.border,
                      borderRadius: 10,
                      padding: 10,
                      gap: 8,
                      backgroundColor: colors.bg,
                    }}
                  >
                    <View style={[styles.row, { alignItems: 'center', gap: 10 }]}>
                      <Image
                        source={{ uri: uploadedPhoto.uri }}
                        style={{ width: 64, height: 64, borderRadius: 8, backgroundColor: colors.card }}
                        resizeMode="cover"
                      />
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text style={{ color: colors.text, fontWeight: '700' }} numberOfLines={1}>
                          Photo: {uploadedPhoto.name}
                        </Text>
                        <Text style={styles.muted}>
                          {uploadedPhoto.ocrAvailable
                            ? 'Review or edit lines read from the photo (1 item per line).'
                            : 'Type Size + Label or Item Name from this photo (1 item per line).'}
                        </Text>
                      </View>
                    </View>
                    <TextInput
                      style={[styles.input, { minHeight: 74, textAlignVertical: 'top' }]}
                      multiline
                      placeholder="15MMX4X8 KP NS"
                      placeholderTextColor={colors.muted}
                      value={uploadedPhoto.editText}
                      onChangeText={(t) =>
                        setUploadedPhoto((prev) => (prev ? { ...prev, editText: t } : prev))
                      }
                      autoCapitalize="characters"
                    />
                    <View style={styles.row}>
                      <Button
                        title="Match Photo Text"
                        style={{ flex: 1 }}
                        color={kindColor[mode]}
                        onPress={matchUploadedPhotoText}
                      />
                      <Button
                        title="Clear"
                        variant="outline"
                        onPress={() => {
                          setUploadedPhoto(null);
                          setPhotoError(null);
                        }}
                      />
                    </View>
                  </View>
                )}
              </Card>

              {/* Ambiguous matches / Size + Label tie picker */}
              {matches.length > 0 && (
                <Card style={{ gap: 8, borderColor: colors.primary }}>
                  <Text style={styles.title}>
                    Choose Item Type ({matches.length} match{matches.length === 1 ? '' : 'es'})
                  </Text>
                  {readText ? <Text style={styles.muted}>Read: “{readText}”</Text> : null}
                  {matches.map((m) => {
                    const g = m.product.structured
                      ? (nameGrade ?? m.product.grade_id ?? standardId)
                      : m.product.grade_id;
                    const activeLocId = usesFrom ? fromId : toId;
                    const onHand = activeLocId ? versionStock(m.product, g, activeLocId) : null;
                    const locCode = activeLocId === fromId ? fromLoc?.code : toLoc?.code;
                    return (
                      <Pressable
                        key={m.product.id}
                        onPress={() =>
                          addItemToCart(m.product, {
                            grade: g,
                            learnFromText: pickFor,
                            alternatives: matches.slice(0, 6),
                          })
                        }
                        style={({ pressed }) => [
                          localStyles.matchRow,
                          pressed && { opacity: 0.7 },
                        ]}
                      >
                        <View style={{ flex: 1, gap: 2 }}>
                          <Text style={{ color: colors.text, fontWeight: '700' }}>{m.product.name}</Text>
                          <Text style={styles.muted}>
                            {m.product.barcode} · {m.product.unit}
                            {onHand != null && locCode ? ` · ${locCode}: ${formatQty(onHand)}` : ''}
                            {` · ${Math.round(m.score * 100)}%`}
                          </Text>
                        </View>
                        <Chip
                          label="+ Add"
                          active
                          color={kindColor[mode]}
                          onPress={() =>
                            addItemToCart(m.product, {
                              grade: g,
                              learnFromText: pickFor,
                              alternatives: matches.slice(0, 6),
                            })
                          }
                        />
                      </Pressable>
                    );
                  })}
                </Card>
              )}

              {unknownText && !matches.length && (
                <Card style={{ borderColor: colors.warn, gap: 8 }}>
                  <Text style={{ color: colors.text, fontWeight: '700' }}>No matching item for “{lookedUp}”</Text>
                  <Text style={styles.muted}>
                    Try Browse catalog below, or search with Size + Label words only.
                  </Text>
                  {can.manageProducts(role) && (
                    <Button
                      title="+ Create new catalog item"
                      variant="outline"
                      onPress={() =>
                        router.push({ pathname: '/product/[id]', params: { id: 'new', text: unknownText } })
                      }
                    />
                  )}
                </Card>
              )}

              {picker && (
                <Card>
                  <ItemPicker
                    products={products}
                    dict={recognition.dict}
                    stockQty={pickerStockQty}
                    onPick={(p) => addItemToCart(p)}
                  />
                </Card>
              )}

              {/* Staged Scanned Cart Tray */}
              {cart.length > 0 && (
                <Card style={{ gap: 10, borderColor: kindColor[mode] }}>
                  <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
                    <Text style={styles.title}>
                      Selected Items ({cart.length}) · {docType}
                    </Text>
                    <Pressable onPress={() => setCart([])} hitSlop={8}>
                      <Text style={{ color: colors.out, fontWeight: '700', fontSize: fs(13) }}>Clear</Text>
                    </Pressable>
                  </View>
                  {cart.map((line, i) => (
                    <View
                      key={line.key}
                      style={[
                        styles.row,
                        {
                          justifyContent: 'space-between',
                          borderTopWidth: i ? 1 : 0,
                          borderTopColor: colors.border,
                          paddingTop: i ? 8 : 0,
                        },
                      ]}
                    >
                      <View style={{ flex: 1 }}>
                        <Text style={{ color: colors.text, fontWeight: '700' }}>{lineDisplayName(line)}</Text>
                        <Text style={styles.muted}>
                          Grade: {gradeShort(line.gradeId, recognition.dict)} · {line.product.unit}
                        </Text>
                      </View>
                      <Pressable onPress={() => removeCartLine(line.key)} hitSlop={8}>
                        <Text style={{ color: colors.out, fontWeight: '800', fontSize: fs(16) }}>✕</Text>
                      </Pressable>
                    </View>
                  ))}
                  <Button
                    title={`Next: Step 2 · Edit List & Qty (${cart.length}) →`}
                    color={kindColor[mode]}
                    onPress={() => {
                      setMessage(null);
                      setLayer(2);
                    }}
                  />
                </Card>
              )}
            </View>
          )}

          {/* ===================== LAYER 2: EDIT ITEMS & QUANTITIES ===================== */}
          {layer === 2 && (
            <View style={{ gap: 12 }}>
              <Card style={{ gap: 8 }}>
                <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.title}>Step 2 · Edit List & Qty</Text>
                    <Text style={styles.muted}>
                      {routeLabel} · {docType}
                    </Text>
                  </View>
                  {!isAdjust && (
                    <Button
                      title="+ Add item"
                      variant="outline"
                      onPress={() => setLayer(1)}
                    />
                  )}
                </View>
              </Card>

              {cart.map((line) => {
                const p = line.product;
                const stockLoc = mode === 'IN' ? toId : fromId;
                const stockLocCode = mode === 'IN' ? toLoc?.code : fromLoc?.code;
                const onHand = versionStock(p, line.gradeId, stockLoc);
                const parsedQty = Number(line.qty.replace(',', '.')) || 0;
                const missingQty = usesFrom && !isAdjust && parsedQty > onHand ? parsedQty - onHand : 0;
                const lineVersions = p.structured ? gradeVersions(products.filter((x) => x.is_active), p, recognition.dict) : [];
                const lineShowGrades = p.structured && grades.length > 0;
                const gradeChoices: (string | null)[] = [
                  ...(lineVersions.some((v) => !v.grade_id) ? [null] : []),
                  ...grades.map((g) => g.id),
                ];
                const isSpecial = lineShowGrades && !!standardId && line.gradeId !== standardId;
                const errText = lineErrors.get(line.key);

                return (
                  <Card key={line.key} style={{ gap: 10, borderLeftWidth: 5, borderLeftColor: kindColor[mode] }}>
                    <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'flex-start' }]}>
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text style={styles.title}>{lineDisplayName(line)}</Text>
                        <Text style={styles.muted}>
                          {p.barcode}
                          {stockLocCode ? ` · On hand at ${stockLocCode}: ${formatQty(onHand)} ${p.unit}` : ''}
                        </Text>
                      </View>
                      <Pressable onPress={() => removeCartLine(line.key)} hitSlop={8}>
                        <Text style={{ color: colors.out, fontWeight: '700', fontSize: fs(13) }}>Remove</Text>
                      </Pressable>
                    </View>

                    {/* Type switcher if this line came from close Size+Label matches */}
                    {(line.alternatives?.length ?? 0) > 1 && (
                      <View style={{ gap: 4 }}>
                        <Text style={styles.muted}>Switch item type:</Text>
                        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                          {line.alternatives!.map((alt) => (
                            <Chip
                              key={alt.product.id}
                              label={alt.product.name}
                              active={familyKey(alt.product) === familyKey(p)}
                              onPress={() => swapCartType(line.key, alt.product)}
                            />
                          ))}
                        </ScrollView>
                      </View>
                    )}

                    {/* Grade selector */}
                    {lineShowGrades && (
                      <View style={{ gap: 4 }}>
                        <Text style={styles.muted}>Grade:</Text>
                        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                          {gradeChoices.map((gId) => (
                            <Chip
                              key={gId ?? 'none'}
                              label={gradeShort(gId, recognition.dict)}
                              active={line.gradeId === gId}
                              onPress={() => setCartGrade(line.key, gId)}
                            />
                          ))}
                        </ScrollView>
                        {isSpecial && (
                          <Text style={{ color: colors.warn, fontSize: fs(12), fontWeight: '600' }}>
                            Non-standard grade ({gradeName(line.gradeId, recognition.dict)}) — add remark in Step 3.
                          </Text>
                        )}
                      </View>
                    )}

                    {/* Quantity controls */}
                    <View style={[styles.row, { alignItems: 'center' }]}>
                      <Button title="−" variant="outline" onPress={() => stepCartQty(line.key, -1)} />
                      <TextInput
                        style={[styles.input, { flex: 1, textAlign: 'center', fontWeight: '800', fontSize: fs(18) }]}
                        keyboardType={allowsDecimals(p.unit) ? 'decimal-pad' : 'number-pad'}
                        value={line.qty}
                        onChangeText={(t) => setCartQty(line.key, t)}
                        placeholder={isAdjust ? 'Count' : 'Qty'}
                        placeholderTextColor={colors.muted}
                        selectTextOnFocus
                      />
                      <Button title="+" variant="outline" onPress={() => stepCartQty(line.key, 1)} />
                      <Text style={{ minWidth: 54, fontWeight: '700', color: colors.text }}>{p.unit}</Text>
                    </View>

                    {missingQty > 0 && (
                      <Text style={{ color: colors.warn, fontWeight: '700', fontSize: fs(13) }}>
                        Exceeds stock by {formatQty(missingQty)} {p.unit} → Source keeps 0 and difference logs to Consolidation.
                      </Text>
                    )}
                    {errText && <Text style={{ color: colors.out, fontWeight: '700' }}>{errText}</Text>}
                  </Card>
                );
              })}

              <View style={styles.row}>
                <Button
                  title={isAdjust ? '← Change item' : '← Add more'}
                  variant="outline"
                  onPress={() => setLayer(1)}
                />
                <Button
                  title="Next: Step 3 · Doc Data →"
                  style={{ flex: 1 }}
                  color={kindColor[mode]}
                  onPress={goToLayer3}
                />
              </View>
            </View>
          )}

          {/* ===================== LAYER 3: DOCUMENT DATA ===================== */}
          {layer === 3 && (
            <Card style={{ gap: 12 }}>
              <Text style={styles.title}>Step 3 · Document Data ({docType})</Text>
              <Text style={styles.muted}>
                Every movement is tagged with Document Type, Number, Date, and Time for CSO tracking & OverCam sync.
              </Text>

              <View style={{ gap: 6 }}>
                <Text style={styles.label}>Document Type</Text>
                <View style={styles.chipRow}>
                  {recognition.docTypes.map((dt) => (
                    <Chip
                      key={dt}
                      label={dt}
                      active={docType === dt}
                      color={colors.primary}
                      onPress={() => setDocType(dt)}
                    />
                  ))}
                </View>
              </View>

              <Field
                label={`${docType} Number (optional)`}
                value={docNumber}
                onChangeText={setDocNumber}
                autoCapitalize="characters"
                placeholder={`e.g. ${docType}-2026-001`}
                maxLength={64}
              />

              <View style={styles.row}>
                <View style={{ flex: 1 }}>
                  <Field
                    label="Customer / Supplier (optional)"
                    value={customerName}
                    onChangeText={setCustomerName}
                    placeholder="e.g. PT Maju"
                    maxLength={80}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <Field
                    label="Container No. (optional)"
                    value={containerNumber}
                    onChangeText={setContainerNumber}
                    autoCapitalize="characters"
                    placeholder="MSKU1234567"
                    maxLength={40}
                  />
                </View>
              </View>

              <View style={styles.row}>
                <View style={{ flex: 1 }}>
                  <Field
                    label="Date (YYYY-MM-DD)"
                    value={docDate}
                    onChangeText={setDocDate}
                    placeholder="2026-12-16"
                    autoCapitalize="none"
                  />
                </View>
                <View style={{ width: 120 }}>
                  <Field
                    label="Time (HH:mm)"
                    value={docTime}
                    onChangeText={setDocTime}
                    placeholder="14:30"
                    autoCapitalize="none"
                  />
                </View>
              </View>
              <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
                <Chip label="Set Current Time" active={false} color={colors.primary} onPress={stampNow} />
                {!parsedDocAtIso && (
                  <Text style={{ color: colors.out, fontWeight: '700', fontSize: fs(12) }}>Invalid date/time</Text>
                )}
              </View>

              <Field
                label={
                  Platform.OS === 'web'
                    ? `Paper Note / Reason (${mode === 'ADJUST' ? 'Adjust / Opname' : mode === 'IN' ? 'Input' : mode === 'OUT' ? 'Output' : 'Transfer'} — required on Web)`
                    : anySpecialGrade
                      ? 'Note / Remark (non-standard grade)'
                      : 'Note / Remark (optional)'
                }
                value={note}
                onChangeText={setNote}
                placeholder={
                  Platform.OS === 'web'
                    ? mode === 'ADJUST'
                      ? 'e.g. Stock Opname / Physical count adjustment from paper…'
                      : mode === 'IN'
                        ? 'e.g. Paper Input DO/SJ number, supplier…'
                        : mode === 'OUT'
                          ? 'e.g. Paper Output DO/SJ number, customer…'
                          : 'e.g. Paper Transfer note…'
                    : anySpecialGrade
                      ? 'Reason for non-standard grade, customer, truck…'
                      : 'Truck plate or remarks…'
                }
                maxLength={400}
              />

              {Platform.OS === 'web' && (
                <View style={{ gap: 6 }}>
                  <Text style={styles.muted}>Quick Web paper note:</Text>
                  <View style={styles.chipRow}>
                    {(mode === 'ADJUST'
                      ? ['Paper Adjust / Count', 'Stock Opname Correction', 'Physical Audit Recount']
                      : mode === 'IN'
                        ? ['Paper Input (SJ/DO)', 'Supplier Paper Receipt', 'Opening / Restock Entry']
                        : mode === 'OUT'
                          ? ['Paper Output (DO/SJ)', 'Counter Sale (OTC)', 'Manual Paper Dispatch']
                          : ['Paper Transfer (TGO)', 'Warehouse Transfer Entry']
                    ).map((preset) => (
                      <Chip
                        key={preset}
                        label={preset}
                        active={note.trim() === preset}
                        color={kindColor[mode]}
                        onPress={() => setNote(preset)}
                      />
                    ))}
                  </View>
                </View>
              )}

              {Platform.OS !== 'web' ? (
                <ProofPhotoPicker
                  photos={proofPhotos}
                  onChange={setProofPhotos}
                  title="Proof Photo / SJ Scan (optional)"
                  subtitle={`Routes automatically to Owner Drive ${mode === 'IN' ? 'Input/' : 'Output/'} with searchable Photo Code`}
                />
              ) : (
                <View
                  style={{
                    backgroundColor: '#EFF6FF',
                    borderColor: '#93C5FD',
                    borderWidth: 1,
                    borderRadius: 10,
                    padding: 10,
                    gap: 2,
                  }}
                >
                  <Text style={{ color: '#1E40AF', fontWeight: '700', fontSize: fs(12) }}>
                    Paper-Only Live Web · Visual proof photos are mobile-only
                  </Text>
                  <Text style={{ color: '#1D4ED8', fontSize: fs(12) }}>
                    Audit tag: {webNoteTagForKind(mode)} (no mobile device slot used)
                  </Text>
                </View>
              )}

              <View style={styles.row}>
                <Button title="← Edit Qty" variant="outline" onPress={() => setLayer(2)} />
                <Button
                  title="Next: Step 4 · Summary →"
                  style={{ flex: 1 }}
                  color={kindColor[mode]}
                  onPress={goToLayer4}
                />
              </View>
            </Card>
          )}

          {/* ===================== LAYER 4: SUMMARY & CONFIRM ===================== */}
          {layer === 4 && (
            <Card style={{ gap: 12, borderColor: kindColor[mode], borderWidth: 2 }}>
              <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
                <Text style={[styles.title, { color: kindColor[mode] }]}>
                  Step 4 · Confirm {ALL_MODES.find((m) => m.kind === mode)?.label}
                </Text>
                <View
                  style={{
                    backgroundColor: colors.bg,
                    borderColor: colors.primary,
                    borderWidth: 1,
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                  }}
                >
                  <Text style={{ color: colors.primary, fontWeight: '800', fontSize: fs(13) }}>
                    {docNumber.trim() ? `${docType} · ${docNumber.trim()}` : docType}
                  </Text>
                </View>
              </View>

              <View style={localStyles.metaBox}>
                <Text style={{ color: colors.text, fontWeight: '700' }}>Route: {routeLabel}</Text>
                <Text style={styles.muted}>Document Date/Time: {docDate} {docTime}</Text>
                {!!(customerName.trim() || containerNumber.trim()) && (
                  <Text style={styles.muted}>
                    Customer / Container: {[customerName.trim(), containerNumber.trim() ? `[${containerNumber.trim()}]` : ''].filter(Boolean).join(' ')}
                  </Text>
                )}
                {Platform.OS !== 'web' && proofPhotos.length > 0 && (
                  <Text style={{ color: colors.primary, fontWeight: '700' }}>
                    Proof Photos Attached: {proofPhotos.length} → Owner Drive ({mode === 'IN' ? 'Input' : 'Output'})
                  </Text>
                )}
                {!!note.trim() && <Text style={styles.muted}>Note: {note.trim()}</Text>}
                {Platform.OS === 'web' && (
                  <Text style={{ color: colors.primary, fontWeight: '700' }}>
                    Web Audit Note: {appendWebNote(note, mode)}
                  </Text>
                )}
                {plan.locked && (
                  <Text style={{ color: colors.warn, fontWeight: '700' }}>
                    Plan read-only: upgrade plan or ask Team Leader to save moves.
                  </Text>
                )}
              </View>

              <View style={{ gap: 8 }}>
                <Text style={styles.label}>Items ({validation.jobs.length})</Text>
                {validation.jobs.map((job, idx) => (
                  <View
                    key={job.line.key}
                    style={[
                      localStyles.summaryRow,
                      idx > 0 && { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 8 },
                    ]}
                  >
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ color: colors.text, fontWeight: '700' }}>{lineDisplayName(job.line)}</Text>
                      <Text style={styles.muted}>
                        Balance: {formatQty(job.have)} → {formatQty(job.after)} {job.line.product.unit}
                      </Text>
                      {job.missing > 0 && (
                        <Text style={{ color: colors.warn, fontWeight: '700', fontSize: fs(12) }}>
                          + Consolidation shortage: {formatQty(job.missing)} {job.line.product.unit}
                        </Text>
                      )}
                    </View>
                    <Text style={{ fontWeight: '800', fontSize: fs(17), color: kindColor[mode] }}>
                      {isAdjust ? '= ' : mode === 'IN' ? '+' : mode === 'OUT' ? '−' : ''}
                      {formatQty(job.qty)} {job.line.product.unit}
                    </Text>
                  </View>
                ))}
              </View>

              <View style={styles.row}>
                <Button title="← Doc Data" variant="outline" onPress={() => setLayer(3)} disabled={busy} />
                <Button
                  title={`Confirm & Save (${validation.jobs.length})`}
                  style={{ flex: 1 }}
                  color={kindColor[mode]}
                  loading={busy}
                  disabled={busy || !validation.jobs.length}
                  onPress={commitAll}
                />
              </View>
            </Card>
          )}

          {!sideBySide && <View style={{ marginTop: 8 }}>{recentPanel}</View>}
        </KeyboardScrollView>
      </View>

      {sideBySide && (
        <View style={{ flex: 0.9, borderLeftWidth: 1, borderLeftColor: colors.border }}>
          <ScrollView contentContainerStyle={[styles.pad, { paddingBottom: 40 }]}>{recentPanel}</ScrollView>
        </View>
      )}

      {!splitCamera && (
        <BarcodeScanner
          visible={camera}
          onClose={() => setCamera(false)}
          onScanned={(c) => {
            setCamera(false);
            setReadText(null);
            setCode(c);
            findText([c]);
          }}
          onText={(blocks) => {
            setCamera(false);
            setReadText(blocks.join(' / '));
            setCode('');
            findText(blocks);
          }}
          onPickedPhoto={handlePickedPhoto}
          initialMode="words"
          fastMode={recognition.config.fast_ocr}
        />
      )}
    </View>
  );
}

const localStyles = StyleSheet.create({
  stepperRow: {
    flexDirection: 'row',
    gap: 6,
  },
  stepPill: {
    flex: 1,
    paddingVertical: 8,
    paddingHorizontal: 4,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  matchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
  },
  metaBox: {
    backgroundColor: colors.bg,
    borderRadius: 10,
    padding: 10,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 4,
  },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
});
