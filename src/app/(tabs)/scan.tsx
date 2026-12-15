import { router, useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  View,
  type LayoutChangeEvent,
  type ScrollViewInstance,
} from 'react-native';
import { BarcodeScanner } from '../../components/BarcodeScanner';
import { ItemPicker } from '../../components/ItemPicker';
import { LocationPicker } from '../../components/LocationPicker';
import { RecentMoves, isRepeatable, type RecentFilter } from '../../components/RecentMoves';
import { describeMove } from '../../components/HistoryList';
import { Button, Card, Chip, Field, styles, Text } from '../../components/ui';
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
import {
  defaultGradeTerm,
  familyKey,
  gradeList,
  gradeName,
  gradeShort,
  gradeVersions,
  mappedGradeId,
  versionName,
} from '../../lib/grades';
import { cached, submitScan, useOnline, useQueue, type QueuedScan } from '../../lib/offline';
import { useRecognition } from '../../lib/recognition';
import {
  allowsDecimals,
  buildCatalogIndex,
  isSure,
  rankItems,
  spellingKey,
  splitName,
  stripIgnoredWords,
  type ItemMatch,
} from '../../lib/recognize';
import { identifyScanItems, type ScanHit } from '../../lib/scanItems';
import { can } from '../../lib/roles';
import { colors, fs, kindColor } from '../../lib/theme';
import { timeAgo } from '../../lib/time';
import type { Location, MovementKind, MovementRow, Product, StockRow } from '../../lib/types';

const MODES: { kind: MovementKind; label: string }[] = [
  { kind: 'IN', label: 'Stock In' },
  { kind: 'OUT', label: 'Stock Out' },
  { kind: 'TRANSFER', label: 'Transfer' },
  { kind: 'ADJUST', label: 'Adjust' },
];

type BatchLine = {
  key: string;
  hit: ScanHit;
  qty: string;
  error?: string;
};

/** A typed list can be a little longer than one camera read (five lines). */
const MAX_BATCH = 10;

function batchLineId(p: Product, grade: string | null) {
  return `${familyKey(p)}|${grade ?? ''}`;
}

export default function ScanScreen() {
  const role = useRole();
  const { profile, session, plan } = useAuth();
  const canUse = useMoveAccess(); // locations locked by the plan take no moves
  const online = useOnline();
  const queue = useQueue();
  const modes = MODES.filter(
    (m) =>
      (m.kind !== 'ADJUST' || can.adjustStock(role)) &&
      (m.kind !== 'TRANSFER' || can.transfer(role, profile?.can_transfer)),
  );

  // Data (from the server, or the copy on this phone when offline)
  const [locations, setLocations] = useState<Location[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [stockRows, setStockRows] = useState<StockRow[]>([]);
  const [stockKnown, setStockKnown] = useState(false);
  const [syncedAt, setSyncedAt] = useState<string | null>(null);
  const [fromCache, setFromCache] = useState(false);

  const [mode, setMode] = useState<MovementKind>('IN');
  const [fromId, setFromId] = useState<string | null>(null);
  const [toId, setToId] = useState<string | null>(null);

  const [camera, setCamera] = useState(false);
  const [code, setCode] = useState('');
  const [lookedUp, setLookedUp] = useState<string | null>(null);
  const [readText, setReadText] = useState<string | null>(null);
  const [matches, setMatches] = useState<ItemMatch[]>([]);
  /** Up to five items read from one scan, in order, each with its own grade. */
  const [scanHits, setScanHits] = useState<ScanHit[]>([]);
  /** More than one item from the last scan: a quantity on each line, saved together. */
  const [batch, setBatch] = useState<BatchLine[]>([]);
  const [batchNote, setBatchNote] = useState('');
  /** Picking adds a line to the list instead of opening the single-item form. */
  const [adding, setAdding] = useState(false);
  /** Landscape keeps the camera beside the form until it is closed. */
  const [cameraAside, setCameraAside] = useState(true);
  /** The match list came from text, and the user had to pick: remember the pick for that text. */
  const [pickFor, setPickFor] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const recognition = useRecognition();
  const catalogIndex = useMemo(() => buildCatalogIndex(products), [products]);
  const [product, setProduct] = useState<Product | null>(null);
  /** The grade to move: the item's own grade, or another (its version with that grade is used / made). */
  const [gradeId, setGradeId] = useState<string | null>(null);
  /** The grade written on the label that was read, if any. */
  const [readGrade, setReadGrade] = useState<string | null>(null);
  /** Grade a recognition entry assigned for the text just read. Null when the text named none. */
  const [nameGrade, setNameGrade] = useState<string | null>(null);
  const [qty, setQty] = useState('1');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [recent, setRecent] = useState<MovementRow[]>([]);
  const [recentFromCache, setRecentFromCache] = useState(false);
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentFilter, setRecentFilter] = useState<RecentFilter>('all');
  const [width, setWidth] = useState(0);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const fromRef = useRef(fromId);
  fromRef.current = fromId;
  /** Item and grade on the form. A late stock refresh must not rewrite a different pick. */
  const selection = useRef<{ productId: string | null; grade: string | null }>({ productId: null, grade: null });
  /** Last quantity the form filled in. A refresh replaces it only when the person has not typed. */
  const autoQty = useRef<string | null>(null);
  const stockToken = useRef(0);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  // Text that found nothing; looked up again when coming back from "Register product".
  const unknownCode = useRef<string | null>(null);

  const loadRecent = useCallback(async () => {
    setRecentLoading(true);
    try {
      const r = await cached('recent', () => listHistory({ limit: 40 }));
      setRecent(r.value);
      setRecentFromCache(r.fromCache);
    } catch {
      // keep what is shown
    } finally {
      setRecentLoading(false);
    }
  }, []);

  const loadStock = useCallback(async () => {
    const s = await cached('stock', listMyStock);
    setStockRows(s.value);
    setSyncedAt(s.at);
    setFromCache(s.fromCache);
    setStockKnown(true);
  }, []);

  useFocusEffect(
    useCallback(() => {
      (async () => {
        try {
          const [locs, prods] = await Promise.all([
            cached('locations', listLocations),
            cached('products', listProducts),
          ]);
          const list = locs.value.filter((l) => !plan.locked_locations.includes(l.id));
          setLocations(list);
          setProducts(prods.value);
          // Source must be one of my locations; a transfer may go to any location.
          const own = list.filter((l) => canUse(l.id));
          const wrh = own.find((l) => l.kind === 'warehouse') ?? own[0];
          const store =
            own.find((l) => l.kind === 'store' && l.id !== wrh?.id) ??
            list.find((l) => l.kind === 'store' && l.id !== wrh?.id) ??
            list.find((l) => l.id !== wrh?.id);
          setFromId((cur) => (own.some((l) => l.id === cur) ? cur : (wrh?.id ?? null)));
          setToId((cur) => (list.some((l) => l.id === cur) ? cur : (store?.id ?? wrh?.id ?? null)));
          await loadStock();
          loadRecent();
          if (unknownCode.current) findText([unknownCode.current], prods.value);
        } catch (e) {
          setMessage({ ok: false, text: (e as Error).message });
        }
      })();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []),
  );

  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const stockQty = useMemo(() => {
    if (!stockKnown) return undefined;
    const totals = new Map<string, number>();
    for (const row of stockRows) totals.set(row.product_id, (totals.get(row.product_id) ?? 0) + row.qty);
    return (id: string) => totals.get(id) ?? 0;
  }, [stockRows, stockKnown]);
  const grades = useMemo(() => gradeList(recognition.data.terms), [recognition.data.terms]);
  const standard = useMemo(
    () => defaultGradeTerm(recognition.data.terms, recognition.data.defaultGradeId),
    [recognition.data.terms, recognition.data.defaultGradeId],
  );
  const standardId = standard?.id ?? null;

  /** The version of item p with this grade on this phone (active), or null if it is not made yet. */
  const findVersion = useCallback(
    (p: Product, grade: string | null): Product | null => {
      if (p.grade_id === grade) return p;
      if (!p.structured) return null;
      const key = familyKey(p);
      return products.find((x) => x.is_active && x.grade_id === grade && x.structured && familyKey(x) === key) ?? null;
    },
    [products],
  );

  /** Does a scan waiting on this phone go to this version (id, or not made yet: item key + grade)? */
  const queuedTo = useCallback(
    (q: QueuedScan, id: string | null, key: string, grade: string | null) => {
      if (!q.pick_grade) return id != null && q.product_id === id;
      const base = productById.get(q.product_id);
      return !!base && familyKey(base) === key && (q.grade_id ?? null) === grade;
    },
    [productById],
  );

  /** Stock of item p in this grade at a location, including scans still waiting to sync on this phone. */
  const versionStock = useCallback(
    (p: Product, grade: string | null, locationId: string | null) => {
      if (!locationId) return 0;
      const v = findVersion(p, grade);
      const key = familyKey(p);
      const saved = v ? (stockRows.find((s) => s.product_id === v.id && s.location_id === locationId)?.qty ?? 0) : 0;
      const waiting = queue
        .filter((q) => q.status === 'pending' && queuedTo(q, v?.id ?? null, key, grade))
        .reduce(
          (n, q) =>
            n + (q.to_id === locationId && q.kind === 'IN' ? q.qty : 0) - (q.from_id === locationId ? q.qty : 0),
          0,
        );
      return saved + waiting;
    },
    [findVersion, stockRows, queue, queuedTo],
  );
  const stockAt = useCallback(
    (locationId: string | null) => (product ? versionStock(product, gradeId, locationId) : 0),
    [product, gradeId, versionStock],
  );

  /** Ids whose on-screen quantities this pick shows (this item and its other grades). */
  function itemStockIds(p: Product): string[] {
    const ids = [p.id];
    if (!p.structured) return ids;
    const key = familyKey(p);
    for (const x of products) {
      if (x.id !== p.id && x.is_active && x.structured && familyKey(x) === key) ids.push(x.id);
    }
    return ids;
  }

  /**
   * Replace this item's rows with a fresh read. The list copy can be stale, and a missing
   * row is shown as 0, which blocks Stock Out and Transfer. The adjust box is updated only
   * while it still holds the number the form filled in.
   */
  function refreshPickedStock(p: Product) {
    const ids = itemStockIds(p);
    const token = ++stockToken.current;
    stockForProducts(ids)
      .then((fresh) => {
        if (stockToken.current !== token) return;
        setStockRows((prev) => [...prev.filter((s) => !ids.includes(s.product_id)), ...fresh]);
        const held = autoQty.current;
        const sel = selection.current;
        if (held == null || sel.productId !== p.id) return;
        const next = formatQty(versionStockFrom(fresh, p, sel.grade, fromRef.current));
        autoQty.current = next;
        setQty((cur) => (cur === held ? next : cur));
      })
      .catch(() => {});
  }

  function versionStockFrom(rows: StockRow[], p: Product, grade: string | null, locationId: string | null) {
    if (!locationId) return 0;
    const v = findVersion(p, grade);
    const key = familyKey(p);
    const saved = v ? (rows.find((s) => s.product_id === v.id && s.location_id === locationId)?.qty ?? 0) : 0;
    const waiting = queue
      .filter((q) => q.status === 'pending' && queuedTo(q, v?.id ?? null, key, grade))
      .reduce(
        (n, q) => n + (q.to_id === locationId && q.kind === 'IN' ? q.qty : 0) - (q.from_id === locationId ? q.qty : 0),
        0,
      );
    return saved + waiting;
  }

  function setAutoQty(next: string) {
    autoQty.current = next;
    setQty(next);
  }

  /**
   * Use this item. `grade` is the grade the name assigned (a grade in the text, or a recognition
   * entry). Leave it out to use the grade already stored for this lookup. A structured item with
   * no grade of its own uses the standard grade.
   */
  function choose(p: Product, learnIt = false, grade?: string | null) {
    if (learnIt && pickFor && !/[\r\n]/.test(pickFor) && spellingKey(pickFor).length <= 95) {
      recognition.learn(pickFor, p.id);
    }
    const fromName = grade !== undefined ? grade : nameGrade;
    const g = !p.structured ? p.grade_id : (fromName ?? p.grade_id ?? standardId);
    setPickFor(null);
    setPicker(false);
    setBatch([]);
    setAdding(false);
    setProduct(p);
    setGradeId(g);
    unknownCode.current = null;
    selection.current = { productId: p.id, grade: g };
    if (mode === 'ADJUST') setAutoQty(formatQty(versionStock(p, g, fromId)));
    else {
      autoQty.current = null;
      setQty('1');
    }
    refreshPickedStock(p);
  }

  function chooseGrade(g: string | null) {
    selection.current = { productId: selection.current.productId, grade: g };
    setGradeId(g);
    if (product && mode === 'ADJUST') setAutoQty(formatQty(versionStock(product, g, fromId)));
  }

  /** Stock for every line of a multi-item scan, including each grade version. */
  function loadBatchStock(hits: ScanHit[]) {
    const ids = new Set<string>();
    for (const h of hits) {
      ids.add(h.product.id);
      const v = findVersion(h.product, h.gradeId);
      if (v) ids.add(v.id);
    }
    const idList = [...ids];
    if (!idList.length) return;
    stockForProducts(idList)
      .then((fresh) => {
        setStockRows((prev) => [...prev.filter((s) => !idList.includes(s.product_id)), ...fresh]);
      })
      .catch(() => {});
  }

  function mergeHits(rows: BatchLine[], hits: ScanHit[], replace: boolean): BatchLine[] {
    const base = replace ? [] : rows;
    const seen = new Set(base.map((r) => batchLineId(r.hit.product, r.hit.gradeId)));
    const next = [...base];
    for (const h of hits) {
      const id = batchLineId(h.product, h.gradeId);
      if (seen.has(id) || next.length >= MAX_BATCH) continue;
      seen.add(id);
      next.push({ key: `${id}|${next.length}`, hit: h, qty: '' });
    }
    return next;
  }

  /** Add one item to the multi-line list. Grade defaults to the item's own grade. */
  function addBatchLine(p: Product, grade: string | null, qty = '') {
    const g = p.structured ? (grade ?? p.grade_id ?? standardId) : p.grade_id;
    const id = batchLineId(p, g);
    if (batch.some((r) => batchLineId(r.hit.product, r.hit.gradeId) === id)) {
      setMessage({ ok: false, text: `${p.name} is already on the list.` });
      return;
    }
    if (batch.length >= MAX_BATCH) {
      setMessage({ ok: false, text: `Up to ${MAX_BATCH} lines.` });
      return;
    }
    const hit: ScanHit = { product: p, text: p.name, score: 1, gradeId: g };
    setBatch((rows) => [...rows, { key: `${id}|${rows.length}`, hit, qty }]);
    setProduct(null);
    setAdding(true);
    loadBatchStock([hit]);
  }

  /** Exact barcode / code first; fast indexed match by active scanner rules, showing tied Types to pick cleanly. */
  function findText(blocks: string[], list: Product[] = products) {
    const text = blocks.join(' ').trim();
    if (!text) return;
    setMessage(null);
    setLookedUp(text);
    setPicker(false);
    const activeIndex = list === products ? catalogIndex : buildCatalogIndex(list);
    const ruleOpts = { config: recognition.config, index: activeIndex };
    const hits = identifyScanItems(blocks, list, recognition.dict, recognition.learned, ruleOpts);
    const processed = recognition.config.ignore_words.length
      ? stripIgnoredWords(text, recognition.config.ignore_words)
      : text;
    const parts = splitName(processed, recognition.dict, true);
    setReadGrade(parts.gradeId);
    setNameGrade(hits[0]?.gradeId ?? mappedGradeId(parts, recognition.dict));
    const singleLine = blocks.length === 1 && !/[\r\n]/.test(blocks[0]) && spellingKey(text).length <= 95;
    const keepList = batch.length > 0 || adding;

    if (hits.length > 1 || (keepList && hits.length >= 1)) {
      const seen = new Set<string>();
      setMatches(
        hits
          .map((h) => ({ product: h.product, score: h.score, learned: h.learned }))
          .filter((m) => !seen.has(familyKey(m.product)) && !!seen.add(familyKey(m.product))),
      );
      setScanHits(hits);
      stockToken.current += 1;
      selection.current = { productId: null, grade: null };
      autoQty.current = null;
      setProduct(null);
      setAdding(true);
      if (!keepList) {
        setBatchNote('');
        if (mode === 'ADJUST') chooseMode('IN');
      }
      setBatch((rows) => mergeHits(rows, hits, !keepList));
      loadBatchStock(hits);
      setPickFor(null);
      unknownCode.current = null;
      return;
    }

    if (hits.length === 1) {
      const hit = hits[0];
      const seen = new Set<string>();
      const altList = (hit.alternatives?.length ? hit.alternatives : [{ product: hit.product, score: hit.score, learned: hit.learned }])
        .filter((m) => !seen.has(familyKey(m.product)) && !!seen.add(familyKey(m.product)))
        .slice(0, 8);
      setMatches(altList);
      const canAuto = recognition.config.auto_pick_single && !!hit.sure;
      if (canAuto) {
        setScanHits(hits);
        setBatch([]);
        setAdding(false);
        choose(hit.product, false, hit.gradeId);
        return;
      }
      // Multiple types matched (e.g. PLAT BESI SS400 vs PLAT BESI): let user pick which type!
      setScanHits([]);
      stockToken.current += 1;
      selection.current = { productId: null, grade: null };
      autoQty.current = null;
      setBatch([]);
      setProduct(null);
      const strongCount = altList.filter((m) => m.score >= 0.78).length;
      setPickFor(strongCount < 2 && singleLine ? text : null);
      unknownCode.current = null;
      const altIds = altList.map((m) => m.product.id);
      if (altIds.length) {
        stockForProducts(altIds)
          .then((fresh) => setStockRows((prev) => [...prev.filter((s) => !altIds.includes(s.product_id)), ...fresh]))
          .catch(() => {});
      }
      return;
    }

    setScanHits([]);
    const seen = new Set<string>();
    const found = rankItems(blocks, list, recognition.dict, recognition.learned, 12, ruleOpts)
      .filter((m) => !seen.has(familyKey(m.product)) && !!seen.add(familyKey(m.product)))
      .slice(0, 8);
    setMatches(found);

    if (recognition.config.auto_pick_single && isSure(found)) {
      const mapped = mappedGradeId(parts, recognition.dict);
      if (keepList) addBatchLine(found[0].product, mapped);
      else choose(found[0].product, false, mapped);
    } else if (keepList) {
      setMessage({ ok: false, text: `No matching item to add for “${text}”.` });
    } else {
      stockToken.current += 1;
      selection.current = { productId: null, grade: null };
      autoQty.current = null;
      setBatch([]);
      setProduct(null);
      const strongCount = found.filter((m) => m.score >= 0.78).length;
      setPickFor(found.length && strongCount < 2 && singleLine ? text : null);
      unknownCode.current = found.length ? null : text;
      const foundIds = found.map((m) => m.product.id);
      if (foundIds.length) {
        stockForProducts(foundIds)
          .then((fresh) => setStockRows((prev) => [...prev.filter((s) => !foundIds.includes(s.product_id)), ...fresh]))
          .catch(() => {});
      }
    }
  }

  function reset() {
    unknownCode.current = null;
    stockToken.current += 1;
    selection.current = { productId: null, grade: null };
    autoQty.current = null;
    setPickFor(null);
    setPicker(false);
    setCode('');
    setLookedUp(null);
    setReadText(null);
    setMatches([]);
    setScanHits([]);
    setBatch([]);
    setBatchNote('');
    setAdding(false);
    setProduct(null);
    setGradeId(null);
    setReadGrade(null);
    setNameGrade(null);
    setQty('1');
    setNote('');
  }

  const mine = locations.filter((l) => canUse(l.id));
  // Which side(s) each mode uses. ADJUST uses the "from" picker as its location.
  const isAdjust = mode === 'ADJUST';
  const usesFrom = mode === 'OUT' || mode === 'TRANSFER' || isAdjust;
  const usesTo = mode === 'IN' || mode === 'TRANSFER';
  const fromLoc = locations.find((l) => l.id === fromId);
  const toLoc = locations.find((l) => l.id === toId);
  const qtyNum = Number(qty.replace(',', '.'));
  const available = stockAt(fromId);

  function chooseMode(k: MovementKind) {
    setMode(k);
    // Stock In must go into one of my own locations.
    if (k === 'IN' && !canUse(toId)) setToId(mine[0]?.id ?? null);
    if (k === 'ADJUST') setAutoQty(formatQty(stockAt(fromId)));
    else {
      autoQty.current = null;
      setQty('1');
    }
  }

  function chooseFrom(id: string) {
    setFromId(id);
    fromRef.current = id;
    if (isAdjust) setAutoQty(formatQty(stockAt(id)));
  }

  // The version that is moved: the item itself, another grade of it, or one not made yet (null).
  const target = product ? findVersion(product, gradeId) : null;
  const targetName = product ? (target?.name ?? versionName(product, gradeId, recognition.dict)) : '';
  const versions = useMemo(
    () =>
      product
        ? gradeVersions(
            products.filter((p) => p.is_active),
            product,
            recognition.dict,
          )
        : [],
    [product, products, recognition.dict],
  );
  const showGrades = !!product?.structured && grades.length > 0;
  const gradeIsSpecial = showGrades && !!standard && gradeId !== standard.id;
  const gradeChoices: (string | null)[] = [
    ...(versions.some((v) => !v.grade_id) ? [null] : []),
    ...grades.map((g) => g.id),
  ];

  let problem: string | null = null;
  if (!product) problem = 'Scan or pick an item first';
  else if (!allowsDecimals(product.unit) && qty.trim() !== '' && !Number.isInteger(qtyNum))
    problem = `${product.unit} is counted in whole numbers (only KG takes decimals)`;
  else if (isAdjust) {
    if (!online) problem = 'A stock count needs internet (it must be checked against current stock)';
    else if (qty.trim() === '' || !(qtyNum >= 0)) problem = 'Enter the counted quantity (0 or more)';
    else if (!fromLoc) problem = 'Pick a location';
    else if (qtyNum === available) problem = `Stock at ${fromLoc.code} is already ${formatQty(available)}`;
  } else if (!(qtyNum > 0)) problem = 'Enter a quantity above 0';
  else if (usesFrom && !fromLoc) problem = 'Pick a source location';
  else if (usesTo && !toLoc) problem = 'Pick a destination location';
  else if (mode === 'TRANSFER' && fromId === toId) problem = 'Source and destination must differ';

  const shortageQty = usesFrom && !isAdjust && product && qtyNum > available ? qtyNum - available : 0;

  const unit = product?.unit ?? '';
  const q = `${formatQty(qtyNum || 0)} ${unit}`.trim();
  const summary = isAdjust
    ? `Set ${fromLoc?.code ?? '?'}: ${formatQty(available)} → ${q}`
    : mode === 'IN'
      ? `In ${q} → ${toLoc?.code ?? '?'}`
      : mode === 'OUT'
        ? `Out ${q} ← ${fromLoc?.code ?? '?'}`
        : `Send ${q}  ${fromLoc?.code ?? '?'} → ${toLoc?.code ?? '?'}`;

  async function submit() {
    if (!product || problem) return;
    setBusy(true);
    const name = targetName;
    const newVersion = !target;
    const missing = shortageQty;
    try {
      if (mode === 'ADJUST') {
        await recordAdjustment({
          productId: showGrades ? product.id : (target?.id ?? product.id),
          locationId: fromId!,
          newQty: qtyNum,
          note,
          // Graded save finds or makes the version and keeps the first remark on it.
          grade: showGrades ? { id: gradeId } : undefined,
        });
        setMessage({ ok: true, text: `Saved: ${name} — ${summary}` });
      } else {
        const { queued } = await submitScan({
          kind: mode,
          product_id: showGrades ? product.id : (target?.id ?? product.id),
          product_name: name,
          ...(showGrades ? { pick_grade: true, grade_id: gradeId } : {}),
          unit: product.unit,
          qty: qtyNum,
          from_id: usesFrom ? fromId : null,
          to_id: usesTo ? toId : null,
          from_code: usesFrom ? (fromLoc?.code ?? null) : null,
          to_code: usesTo ? (toLoc?.code ?? null) : null,
          note,
        });
        const shortageNote =
          missing > 0
            ? ` Source kept at 0; missing ${formatQty(missing)} ${product.unit} logged to Consolidation.`
            : '';
        setMessage({
          ok: true,
          text: queued
            ? `Saved on this phone: ${name} — ${summary}. It will be sent when you are back online.${shortageNote}`
            : mode === 'TRANSFER'
              ? `Sent: ${name} — ${summary}. Waiting for ${toLoc?.code} to receive it.${shortageNote}`
              : `Saved: ${name} — ${summary}.${shortageNote}`,
        });
      }
      reset();
      loadStock().catch(() => {});
      loadRecent();
      // A new grade version, or a remark just stored on one, should be on this phone next time.
      if (newVersion || (gradeIsSpecial && note.trim())) {
        cached('products', listProducts)
          .then((r) => setProducts(r.value))
          .catch(() => {});
      }
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  function stepLine(key: string, d: number) {
    setBatch((rows) =>
      rows.map((r) => {
        if (r.key !== key) return r;
        const n = Number(r.qty.replace(',', '.')) || 0;
        const next = Math.max(0, n + d);
        const text = allowsDecimals(r.hit.product.unit) ? String(Math.round(next * 1000) / 1000) : String(next);
        return { ...r, qty: next === 0 ? '' : text, error: undefined };
      }),
    );
  }

  /** Save every line that has a quantity. Empty and 0 are skipped. Failures stay on the list. */
  async function submitBatch() {
    const kind = mode === 'IN' || mode === 'OUT' || mode === 'TRANSFER' ? mode : null;
    if (!kind) {
      setMessage({ ok: false, text: 'Choose Stock In, Stock Out, or Transfer for these lines.' });
      return;
    }
    const sourceId = kind === 'IN' ? null : fromId;
    const destId = kind === 'OUT' ? null : toId;
    const source = locations.find((l) => l.id === sourceId);
    const dest = locations.find((l) => l.id === destId);
    if (kind !== 'IN' && !source) {
      setMessage({ ok: false, text: 'Pick a source location' });
      return;
    }
    if (kind !== 'OUT' && !dest) {
      setMessage({ ok: false, text: 'Pick a destination location' });
      return;
    }
    if (kind === 'TRANSFER' && sourceId === destId) {
      setMessage({ ok: false, text: 'Source and destination must differ' });
      return;
    }
    const stockAtId = kind === 'IN' ? destId : sourceId;
    const lineError = new Map<string, string>();
    const jobs: { line: BatchLine; qty: number; missing: number }[] = [];
    for (const line of batch) {
      const raw = line.qty.trim();
      if (!raw) continue;
      const n = Number(raw.replace(',', '.'));
      if (!(n > 0)) continue;
      const p = line.hit.product;
      const name = p.structured ? versionName(p, line.hit.gradeId, recognition.dict) : p.name;
      if (!allowsDecimals(p.unit) && !Number.isInteger(n)) {
        lineError.set(line.key, `${name}: ${p.unit} is counted in whole numbers (only KG takes decimals)`);
        continue;
      }
      if (kind !== 'IN') {
        const have = versionStock(p, line.hit.gradeId, stockAtId);
        jobs.push({ line, qty: n, missing: Math.max(0, n - have) });
      } else {
        jobs.push({ line, qty: n, missing: 0 });
      }
    }
    if (!jobs.length && lineError.size === 0) {
      setMessage({ ok: false, text: 'Enter a quantity above 0 on at least one line.' });
      return;
    }
    setBusy(true);
    const results: { ok: boolean; text: string }[] = [];
    for (const text of lineError.values()) results.push({ ok: false, text });
    let madeVersion = false;
    for (const job of jobs) {
      const p = job.line.hit.product;
      const g = job.line.hit.gradeId;
      const showLineGrades = p.structured && grades.length > 0;
      const version = findVersion(p, g);
      const name = showLineGrades ? (version?.name ?? versionName(p, g, recognition.dict)) : p.name;
      try {
        const { queued } = await submitScan({
          kind,
          product_id: showLineGrades ? p.id : (version?.id ?? p.id),
          product_name: name,
          ...(showLineGrades ? { pick_grade: true, grade_id: g } : {}),
          unit: p.unit,
          qty: job.qty,
          from_id: sourceId,
          to_id: destId,
          from_code: source?.code ?? null,
          to_code: dest?.code ?? null,
          note: batchNote,
        });
        if (showLineGrades && !version) madeVersion = true;
        const moved = `${formatQty(job.qty)} ${p.unit}`;
        const shortText = job.missing > 0 ? ` (missing ${formatQty(job.missing)} logged to Consolidation)` : '';
        const detail =
          kind === 'TRANSFER'
            ? `${name}: sent ${moved} ${source?.code} → ${dest?.code}. Waiting for ${dest?.code} to receive it.${shortText}`
            : kind === 'IN'
              ? `${name}: in ${moved} at ${dest?.code}`
              : `${name}: out ${moved} at ${source?.code}${shortText}`;
        results.push({
          ok: true,
          text: queued ? `${name}: saved on this phone, ${moved}${shortText}` : detail,
        });
      } catch (e) {
        const text = `${name}: ${(e as Error).message}`;
        lineError.set(job.line.key, text);
        results.push({ ok: false, text });
      }
    }
    const savedKeys = new Set(jobs.filter((j) => !lineError.has(j.line.key)).map((j) => j.line.key));
    setBatch((rows) => {
      if (lineError.size === 0) return [];
      return rows
        .filter((r) => !savedKeys.has(r.key))
        .map((r) => ({ ...r, error: lineError.get(r.key)?.replace(/^.*?: /, '') }));
    });
    if (lineError.size === 0) {
      setScanHits([]);
      setBatchNote('');
      setAdding(false);
    }
    const failed = results.filter((r) => !r.ok).length;
    setMessage({
      ok: failed === 0,
      text: results.map((r) => `${r.ok ? 'Saved' : 'Not saved'} — ${r.text}`).join('\n'),
    });
    loadStock().catch(() => {});
    loadRecent();
    if (madeVersion || batchNote.trim()) {
      cached('products', listProducts)
        .then((r) => setProducts(r.value))
        .catch(() => {});
    }
    setBusy(false);
  }

  const step = (d: number) => setQty(String(Math.max(0, (Number(qty) || 0) + d)));
  /** Can this move be done again as it was, by me? */
  function canRedo(m: MovementRow) {
    if (!isRepeatable(m) || !modes.some((x) => x.kind === m.kind)) return false;
    if (m.kind === 'IN') return canUse(m.to_location_id);
    if (m.kind === 'OUT') return canUse(m.from_location_id);
    return canUse(m.from_location_id) && locations.some((l) => l.id === m.to_location_id);
  }

  /** Fill the form from a recent move (same product, type, locations, qty). */
  function useMove(m: MovementRow) {
    const p = products.find((x) => x.id === m.product_id);
    if (!p) {
      setMessage({ ok: false, text: `${m.product_name} is no longer an active product.` });
      return;
    }
    setLookedUp(null);
    setReadText(null);
    setMatches([]);
    setCode('');
    setNote('');
    if (canRedo(m)) {
      setBatch([]);
      setAdding(false);
      setMode(m.kind);
      if (m.from_location_id) {
        setFromId(m.from_location_id);
        fromRef.current = m.from_location_id;
      }
      if (m.to_location_id) setToId(m.to_location_id);
      setProduct(p);
      setGradeId(p.grade_id);
      selection.current = { productId: p.id, grade: p.grade_id };
      autoQty.current = null;
      setReadGrade(null);
      setNameGrade(null);
      setQty(formatQty(m.qty));
      setMessage(null);
      refreshPickedStock(p);
    } else {
      choose(p); // only the product: that move can't be redone as it was
      setMessage({ ok: true, text: `${p.name} selected. Pick the type and quantity.` });
    }
    scrollRef.current?.scrollTo({ y: 0, animated: true });
  }

  /** Do a recent move again as it was, after a confirm. */
  async function repeatMove(m: MovementRow) {
    if (!canRedo(m)) {
      Alert.alert('Cannot repeat', 'You are not allowed to do this move at these locations.');
      return;
    }
    const p = products.find((x) => x.id === m.product_id);
    if (!p) {
      Alert.alert('Cannot repeat', `${m.product_name} is no longer an active product.`);
      return;
    }
    let have = m.from_location_id != null ? versionStock(p, p.grade_id, m.from_location_id) : Infinity;
    if (m.from_location_id != null) {
      try {
        const fresh = await stockForProducts([p.id]);
        setStockRows((prev) => [...prev.filter((s) => s.product_id !== p.id), ...fresh]);
        have = versionStockFrom(fresh, p, p.grade_id, m.from_location_id);
      } catch {
        // The copy already on this phone is the best we have while offline.
      }
    }
    const short = m.from_location_id != null && m.qty > have ? m.qty - have : 0;
    const what = `${describeMove(m)}  ${formatQty(m.qty)} ${p.unit}  ${p.name}`;
    const confirmBody = short
      ? `${what}\n\nOnly ${formatQty(have)} ${p.unit} at ${m.from_code} — source stops at 0 and missing ${formatQty(short)} ${p.unit} goes to Consolidation.`
      : what;
    Alert.alert('Repeat this move?', confirmBody, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Repeat',
        onPress: async () => {
          try {
            const { queued } = await submitScan({
              kind: m.kind as 'IN' | 'OUT' | 'TRANSFER',
              product_id: p.id,
              product_name: p.name,
              unit: p.unit,
              qty: m.qty,
              from_id: m.from_location_id,
              to_id: m.kind === 'OUT' ? null : m.to_location_id,
              from_code: m.from_code,
              to_code: m.kind === 'OUT' ? null : m.to_code,
              note: m.note ?? '',
            });
            setMessage({
              ok: true,
              text: queued ? `Saved on this phone: ${what}. It will be sent when online.` : `Done: ${what}`,
            });
            loadStock().catch(() => {});
            loadRecent();
          } catch (e) {
            setMessage({ ok: false, text: (e as Error).message });
          }
        },
      },
    ]);
  }

  const myId = session?.user.id;
  const recentShown = recentFilter === 'mine' ? recent.filter((m) => m.created_by === myId) : recent;
  const sideBySide = width >= 1100;
  const splitCamera = width >= 700 && cameraAside;

  const recentPanel = (
    <View style={!sideBySide ? { marginTop: 16 } : undefined}>
      <RecentMoves
        rows={recentShown}
        queued={queue}
        filter={recentFilter}
        onFilter={setRecentFilter}
        onUse={useMove}
        onRepeat={repeatMove}
        onRefresh={loadRecent}
        loading={recentLoading}
        offline={recentFromCache}
      />
    </View>
  );

  const pendingCount = queue.filter((q) => q.status === 'pending').length;
  const failedCount = queue.filter((q) => q.status === 'failed').length;
  const otherMatches = useMemo(
    () => (product ? matches.filter((m) => familyKey(m.product) !== familyKey(product)) : matches),
    [matches, product],
  );
  const readCategory = useMemo(
    () => (lookedUp ? splitName(lookedUp, recognition.dict, true).categoryId : null),
    [lookedUp, recognition.dict],
  );

  return (
    <KeyboardAvoidingView
      style={[styles.screen, (splitCamera || sideBySide) && { flexDirection: 'row' }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 64 : 0}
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
          />
        </View>
      )}
      <ScrollView
        ref={scrollRef}
        style={(splitCamera || sideBySide) ? { flex: 1, minWidth: 0 } : undefined}
        contentContainerStyle={[styles.pad, { paddingBottom: 48 }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        {(!online || fromCache) && (
          <Card style={{ borderColor: colors.warn, backgroundColor: colors.warnBg }}>
            <Text style={{ color: colors.text, fontWeight: '700' }}>{online ? 'Showing saved data' : 'Offline'}</Text>
            <Text style={{ color: colors.text }}>
              In / Out / Transfer are saved on this phone and sent automatically when you are back online.
              {syncedAt ? ` Stock shown as of ${timeAgo(syncedAt)}.` : ''}
            </Text>
          </Card>
        )}
        {(pendingCount > 0 || failedCount > 0) && (
          <Pressable onPress={() => router.push('/queue')}>
            <Card style={{ borderColor: failedCount ? colors.out : colors.primary }}>
              <Text style={{ color: colors.text, fontWeight: '700' }}>
                {pendingCount ? `${pendingCount} waiting to sync` : ''}
                {pendingCount && failedCount ? ' · ' : ''}
                {failedCount ? `${failedCount} need attention` : ''}
              </Text>
              <Text style={styles.muted}>Tap to see them</Text>
            </Card>
          </Pressable>
        )}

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
            onChange={chooseFrom}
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

        <View style={styles.row}>
          {splitCamera ? (
            <Button
              title="Hide camera"
              variant="outline"
              color={kindColor[mode]}
              onPress={() => setCameraAside(false)}
              style={{ flex: 1 }}
            />
          ) : width >= 700 ? (
            <Button
              title="Show camera"
              onPress={() => setCameraAside(true)}
              color={kindColor[mode]}
              style={{ flex: 1 }}
            />
          ) : (
            <Button
              title="Scan with camera"
              onPress={() => setCamera(true)}
              color={kindColor[mode]}
              style={{ flex: 1 }}
            />
          )}
          <Button
            title={picker && !adding ? 'Close list' : 'Pick by tapping'}
            variant="outline"
            color={kindColor[mode]}
            onPress={() => {
              setAdding(false);
              setPicker((v) => !v);
              setMessage(null);
            }}
          />
        </View>
        {mode !== 'ADJUST' && (
          <Button
            title={
              batch.length >= MAX_BATCH
                ? `${MAX_BATCH} lines`
                : batch.length
                  ? 'Add a line'
                  : 'Several items'
            }
            variant="outline"
            color={kindColor[mode]}
            disabled={batch.length >= MAX_BATCH}
            onPress={() => {
              setAdding(true);
              setPicker(true);
              setMessage(null);
              if (product && batch.length === 0) addBatchLine(product, gradeId, qty);
              else setProduct(null);
            }}
          />
        )}
        <TextInput
          style={styles.input}
          placeholder="…or type size + label (e.g. 15mmx4x8 KP NS), code, then Enter"
          placeholderTextColor={colors.muted}
          value={code}
          onChangeText={setCode}
          onSubmitEditing={() => findText([code])}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
        />
        <Pressable
          onPress={() => router.push('/recognition')}
          style={({ pressed }) => [{ alignSelf: 'flex-start' }, pressed && { opacity: 0.6 }]}
        >
          <Text style={[styles.muted, { fontSize: fs(12) }]}>
            Scanner rule:{' '}
            <Text style={{ color: colors.primary, fontWeight: '700', fontSize: fs(12) }}>
              {recognition.config.match_mode === 'size_label'
                ? 'Size + Label (Fast)'
                : recognition.config.match_mode === 'balanced'
                  ? 'Balanced'
                  : 'Full Name'}
              {recognition.config.fast_ocr ? ' · Fast OCR' : ''}
            </Text>{' '}
            (tap to change)
          </Text>
        </Pressable>

        {message && (
          <Card style={{ borderColor: message.ok ? colors.in : colors.out }}>
            <Text style={{ color: message.ok ? colors.in : colors.out, fontWeight: '600' }}>{message.text}</Text>
          </Card>
        )}

        {readText && <Text style={styles.muted}>Read from label: “{readText}”</Text>}

        {scanHits.length > 0 && batch.length === 0 && (
          <Card style={{ gap: 8 }}>
            <Text style={styles.title}>
              {scanHits.length === 1 ? '1 item' : `${scanHits.length} items`}
            </Text>
            <Text style={styles.muted}>Tap a number to use that item. Each line keeps its own grade.</Text>
            {scanHits.map((h, i) => (
              <Pressable
                key={`${h.product.id}-${i}`}
                onPress={() => choose(h.product, true, h.gradeId)}
                style={({ pressed }) => [{ gap: 2 }, pressed && { opacity: 0.6 }]}
              >
                <Text style={{ color: colors.text, fontWeight: '800' }}>
                  {i + 1}. {h.product.name}
                </Text>
                <Text style={styles.muted}>
                  {h.product.structured ? `Grade ${gradeName(h.gradeId, recognition.dict)} · ` : ''}
                  {Math.round(h.score * 100)}%
                </Text>
              </Pressable>
            ))}
          </Card>
        )}

        {batch.length > 0 && !product && (
          <Card style={{ gap: 10 }}>
            <Text style={styles.title}>
              {batch.length} item{batch.length === 1 ? '' : 's'}
            </Text>
            <Text style={styles.muted}>
              Enter a quantity on each line. Empty or 0 is left as it is. One location for the whole list.
            </Text>
            <View style={styles.chipRow}>
              {modes
                .filter((m) => m.kind !== 'ADJUST')
                .map((m) => (
                  <Chip
                    key={m.kind}
                    label={m.kind === 'IN' ? 'Increase' : m.kind === 'OUT' ? 'Reduce' : 'Transfer'}
                    active={mode === m.kind}
                    color={kindColor[m.kind]}
                    onPress={() => chooseMode(m.kind)}
                  />
                ))}
            </View>
            {mode === 'ADJUST' && (
              <Text style={{ color: colors.warn, fontWeight: '700' }}>
                A stock count is one item at a time. Choose Increase, Reduce, or Transfer for these lines.
              </Text>
            )}
            <Text style={styles.muted}>
              {mode === 'TRANSFER'
                ? `${fromLoc?.code ?? '…'} → ${toLoc?.code ?? '…'}`
                : mode === 'OUT'
                  ? `Take out of ${fromLoc?.code ?? '…'}`
                  : mode === 'IN'
                    ? `Put into ${toLoc?.code ?? '…'}`
                    : 'Pick Increase, Reduce, or Transfer, then the location above.'}
            </Text>
            {batch.map((line, i) => {
              const p = line.hit.product;
              const stockLoc = mode === 'IN' ? toId : fromId;
              const have = versionStock(p, line.hit.gradeId, stockLoc);
              const name = p.structured ? versionName(p, line.hit.gradeId, recognition.dict) : p.name;
              const here =
                mode === 'TRANSFER'
                  ? `${fromLoc?.code ?? '?'} ${formatQty(have)} ${p.unit}`
                  : `${formatQty(have)} ${p.unit} here`;
              return (
                <View
                  key={line.key}
                  style={{
                    gap: 4,
                    borderTopWidth: i ? 1 : 0,
                    borderTopColor: colors.border,
                    paddingTop: i ? 8 : 0,
                  }}
                >
                  <View style={[styles.row, { alignItems: 'flex-start' }]}>
                    <Text style={[styles.title, { flex: 1 }]}>
                      {i + 1}. {name}
                    </Text>
                    <Pressable
                      onPress={() => {
                        const next = batch.filter((r) => r.key !== line.key);
                        setBatch(next);
                        if (!next.length) setScanHits([]);
                      }}
                      hitSlop={8}
                    >
                      <Text style={{ color: colors.out, fontWeight: '700' }}>Remove</Text>
                    </Pressable>
                  </View>
                  <Text style={styles.muted}>
                    {p.structured ? `Grade ${gradeName(line.hit.gradeId, recognition.dict)} · ` : ''}
                    {here}
                  </Text>
                  <View style={styles.row}>
                    <Button title="−" variant="outline" onPress={() => stepLine(line.key, -1)} style={{ width: 48 }} />
                    <TextInput
                      style={[styles.input, { flex: 1, minWidth: 0, textAlign: 'center', fontWeight: '700' }]}
                      keyboardType={allowsDecimals(p.unit) ? 'decimal-pad' : 'number-pad'}
                      value={line.qty}
                      placeholder="Qty"
                      placeholderTextColor={colors.muted}
                      onChangeText={(t) =>
                        setBatch((rows) =>
                          rows.map((r) => (r.key === line.key ? { ...r, qty: t, error: undefined } : r)),
                        )
                      }
                    />
                    <Button title="+" variant="outline" onPress={() => stepLine(line.key, 1)} style={{ width: 48 }} />
                  </View>
                  {mode !== 'IN' && Number(line.qty.replace(',', '.')) > have && (
                    <Text style={{ color: colors.warn, fontSize: fs(12), fontWeight: '600' }}>
                      Only {formatQty(have)} at {fromLoc?.code ?? 'source'} — missing{' '}
                      {formatQty(Number(line.qty.replace(',', '.')) - have)} will go to Consolidation
                    </Text>
                  )}
                  {!line.hit.sure && (line.hit.alternatives?.length ?? 0) > 1 && (
                    <View style={[styles.chipRow, { marginTop: 2 }]}>
                      {line.hit.alternatives!.slice(0, 4).map((alt) => (
                        <Chip
                          key={alt.product.id}
                          label={alt.product.name}
                          active={alt.product.id === line.hit.product.id}
                          color={colors.primary}
                          onPress={() => {
                            const altHit: ScanHit = {
                              ...line.hit,
                              product: alt.product,
                              score: alt.score,
                              gradeId: alt.product.structured ? (line.hit.gradeId ?? alt.product.grade_id ?? standardId) : alt.product.grade_id,
                            };
                            setBatch((rows) => rows.map((r) => (r.key === line.key ? { ...r, hit: altHit } : r)));
                            loadBatchStock([altHit]);
                          }}
                        />
                      ))}
                    </View>
                  )}
                  {!!line.error && <Text style={{ color: colors.out }}>{line.error}</Text>}
                </View>
              );
            })}
            <Field
              label="Note (optional, applied to each line you save)"
              value={batchNote}
              onChangeText={setBatchNote}
              maxLength={400}
              placeholder="e.g. supplier, invoice no."
            />
            <Button
              title={
                mode === 'OUT'
                  ? `Reduce ${batch.length} line${batch.length === 1 ? '' : 's'}`
                  : mode === 'TRANSFER'
                    ? `Send ${batch.length} line${batch.length === 1 ? '' : 's'}`
                    : `Increase ${batch.length} line${batch.length === 1 ? '' : 's'}`
              }
              color={kindColor[mode === 'OUT' || mode === 'TRANSFER' || mode === 'IN' ? mode : 'IN']}
              onPress={submitBatch}
              loading={busy}
              disabled={busy || (mode !== 'IN' && mode !== 'OUT' && mode !== 'TRANSFER')}
            />
            <Button
              title="Cancel"
              variant="outline"
              color={colors.muted}
              onPress={() => {
                setBatch([]);
                setScanHits([]);
                setBatchNote('');
                setAdding(false);
              }}
            />
          </Card>
        )}

        {/* Find an item by tapping: Category → Grade → Label → Size → Brand */}
        {picker && !product && (
          <Card style={{ gap: 8 }}>
            <Text style={styles.title}>Pick the item</Text>
            <ItemPicker
              products={products}
              dict={recognition.dict}
              startCategory={readCategory}
              stockQty={stockQty}
              onPick={(p) => {
                if (adding || batch.length > 0) addBatchLine(p, null);
                else choose(p, !!lookedUp);
              }}
            />
          </Card>
        )}

        {/* No clear match: let the user pick the Type */}
        {lookedUp && !product && !picker && scanHits.length === 0 && matches.length > 0 && (
          <Card style={{ gap: 8 }}>
            <Text style={styles.title}>Choose type / item</Text>
            <Text style={styles.muted}>Matches for “{lookedUp}”</Text>
            {matches.map((m) => {
              const locId = mode === 'IN' ? toId : fromId;
              const locCode = (mode === 'IN' ? toLoc : fromLoc)?.code ?? null;
              const qtyHere = locId ? stockRows.find((s) => s.product_id === m.product.id && s.location_id === locId)?.qty ?? null : null;
              return (
                <MatchRow
                  key={m.product.id}
                  m={m}
                  locCode={locCode}
                  stockQty={qtyHere}
                  onPress={() => choose(m.product, !!pickFor)}
                />
              );
            })}
            <Button title="Not here? Narrow down by tapping" variant="outline" onPress={() => setPicker(true)} />
          </Card>
        )}

        {lookedUp && !product && !picker && matches.length === 0 && !busy && (
          <Card>
            <Text style={styles.title}>No matching item</Text>
            <Text style={styles.muted}>{lookedUp}</Text>
            <Button title="Pick by tapping" variant="outline" onPress={() => setPicker(true)} />
            {can.manageProducts(role) ? (
              online ? (
                <Button
                  title="Register a new item"
                  onPress={() =>
                    router.push({
                      pathname: '/product/[id]',
                      params: readText ? { id: 'new', text: lookedUp } : { id: 'new', barcode: lookedUp },
                    })
                  }
                />
              ) : (
                <Text style={{ color: colors.text }}>Adding products needs internet.</Text>
              )
            ) : (
              <Text style={{ color: colors.text }}>Ask your Team Leader or an Oversee to register this item.</Text>
            )}
          </Card>
        )}

        {product && (
          <Card>
            <Text style={styles.title}>{targetName}</Text>
            <Text style={styles.muted}>{target ? target.barcode : 'New grade version: it gets its own code'}</Text>
            {showGrades && (
              <View style={{ gap: 6, marginTop: 4 }}>
                <Text style={styles.label}>Grade</Text>
                <View style={styles.chipRow}>
                  {gradeChoices.map((g) => (
                    <Chip
                      key={g ?? 'none'}
                      label={gradeName(g, recognition.dict)}
                      active={gradeId === g}
                      color={kindColor[mode]}
                      onPress={() => chooseGrade(g)}
                    />
                  ))}
                </View>
                {readGrade && readGrade !== gradeId && (
                  <Text style={{ color: colors.warn, fontWeight: '600' }}>
                    The label says grade {gradeName(readGrade, recognition.dict)}
                  </Text>
                )}
                {nameGrade && nameGrade !== gradeId && nameGrade !== readGrade && (
                  <Text style={{ color: colors.warn, fontWeight: '600' }}>
                    Recognition assigns grade {gradeName(nameGrade, recognition.dict)}
                  </Text>
                )}
                {standard && (
                  <Text style={styles.muted}>
                    Standard grade: {standard.name}
                    {gradeId !== standard.id ? '. Add a remark for this grade.' : '.'}
                  </Text>
                )}
                {!target && (
                  <Text style={styles.muted}>
                    {mode === 'IN' || mode === 'ADJUST'
                      ? `No ${gradeName(gradeId, recognition.dict)} version of this item yet. It is made when you save.`
                      : `There is no ${gradeName(gradeId, recognition.dict)} stock of this item.`}
                  </Text>
                )}
              </View>
            )}
            <View style={{ gap: 2, marginTop: 6 }}>
              {mine.map((l) => {
                const shown = showGrades ? versions : [product];
                const list = shown.map((v) => ({ v, n: versionStock(v, v.grade_id, l.id) }));
                if (showGrades && !target) list.push({ v: product, n: 0 }); // the version about to be made
                const many = list.length > 1;
                return (
                  <Text key={l.id} style={{ color: colors.text }}>
                    {l.code}:{' '}
                    {many
                      ? list.map(({ v, n }, i) => {
                          const g = i === shown.length ? gradeId : v.grade_id;
                          const sel = g === gradeId;
                          return (
                            <Text key={g ?? 'none'} style={sel ? { fontWeight: '800', color: kindColor[mode] } : null}>
                              {i ? '  ·  ' : ''}
                              {gradeShort(g, recognition.dict)} {formatQty(n)}
                            </Text>
                          );
                        })
                      : null}
                    {many ? (
                      <Text style={styles.muted}> = {formatQty(list.reduce((t, x) => t + x.n, 0))}</Text>
                    ) : (
                      <Text style={{ fontWeight: '700' }}>{formatQty(stockAt(l.id))}</Text>
                    )}
                  </Text>
                );
              })}
            </View>
            {otherMatches.length > 0 && (
              <View style={{ gap: 6, marginTop: 6 }}>
                <Text style={styles.muted}>Not this one?</Text>
                <View style={styles.chipRow}>
                  {otherMatches.slice(0, 4).map((m) => (
                    <Chip
                      key={m.product.id}
                      label={`${m.product.name} · ${Math.round(m.score * 100)}%`}
                      active={false}
                      color={colors.muted}
                      onPress={() => {
                        if (
                          lookedUp &&
                          scanHits.length <= 1 &&
                          !/[\r\n]/.test(lookedUp) &&
                          spellingKey(lookedUp).length <= 95
                        ) {
                          recognition.learn(lookedUp, m.product.id);
                        }
                        choose(m.product);
                      }}
                    />
                  ))}
                </View>
              </View>
            )}

            <Text style={[styles.label, { marginTop: 8 }]}>
              {isAdjust ? `Counted quantity at ${fromLoc?.code ?? '?'}` : 'Quantity'} ({product.unit})
            </Text>
            <View style={styles.row}>
              <Button title="−" variant="outline" onPress={() => step(-1)} style={{ width: 56 }} />
              <TextInput
                style={[
                  styles.input,
                  { flex: 1, minWidth: 0, textAlign: 'center', fontSize: fs(22), fontWeight: '700' },
                ]}
                keyboardType={allowsDecimals(product.unit) ? 'decimal-pad' : 'number-pad'}
                value={qty}
                onChangeText={setQty}
                selectTextOnFocus
              />
              <Button title="+" variant="outline" onPress={() => step(1)} style={{ width: 56 }} />
            </View>
            {target?.grade_note ? <Text style={styles.muted}>Item remark: {target.grade_note}</Text> : null}
            <Field
              label={gradeIsSpecial ? 'Note / Remark' : 'Note (optional)'}
              value={note}
              onChangeText={setNote}
              maxLength={400}
              placeholder={
                gradeIsSpecial
                  ? `Why this is grade ${gradeName(gradeId, recognition.dict)}, not ${standard?.name ?? 'the standard grade'}`
                  : isAdjust
                    ? 'e.g. stock count, damaged'
                    : 'e.g. supplier, invoice no.'
              }
            />

            {shortageQty > 0 && !problem && (
              <Text style={{ color: colors.warn, fontWeight: '600' }}>
                Only {formatQty(available)} {product.unit} at {fromLoc?.code} — stock stops at 0 and missing{' '}
                {formatQty(shortageQty)} {product.unit} goes to Consolidation.
              </Text>
            )}
            {problem && <Text style={{ color: colors.out }}>{problem}</Text>}
            <Button title={`${summary}`} color={kindColor[mode]} onPress={submit} loading={busy} disabled={!!problem} />
            <Button title="Cancel" variant="outline" color={colors.muted} onPress={reset} />
          </Card>
        )}
        {!sideBySide && recentPanel}
      </ScrollView>

      {sideBySide && (
        <ScrollView
          style={{ flex: 1, borderLeftWidth: 1, borderLeftColor: colors.border }}
          contentContainerStyle={styles.pad}
        >
          {recentPanel}
        </ScrollView>
      )}

      {!splitCamera && (
      <BarcodeScanner
        visible={camera}
        fastMode={recognition.config.fast_ocr}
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
      />
      )}
    </KeyboardAvoidingView>
  );
}

const PART_LABEL = { category: 'Category', grade: 'Grade', label: 'Label', size: 'Size', brand: 'Brand', mark: 'Mark' };

function MatchRow({
  m,
  locCode,
  stockQty,
  onPress,
}: {
  m: ItemMatch;
  locCode?: string | null;
  stockQty?: number | null;
  onPress: () => void;
}) {
  const pct = Math.round(m.score * 100);
  const checks = Object.entries(m.checks ?? {}).filter(([, v]) => v !== 'unread') as [
    keyof typeof PART_LABEL,
    'match' | 'differs',
  ][];
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.card,
        { flexDirection: 'row', alignItems: 'center' },
        m.sizeDiffers && { borderColor: colors.warn },
        pressed && { opacity: 0.7 },
      ]}
    >
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={styles.title}>{m.product.name}</Text>
        {checks.length > 0 && (
          <View style={[styles.row, { flexWrap: 'wrap', gap: 6 }]}>
            {checks.map(([k, v]) => (
              <Text
                key={k}
                style={{ fontSize: fs(12), fontWeight: '700', color: v === 'match' ? colors.in : colors.out }}
              >
                {v === 'match' ? '✓' : '✗'} {PART_LABEL[k]}
                {k === 'size' && v === 'differs' ? ' differs' : ''}
              </Text>
            ))}
          </View>
        )}
        <Text style={styles.muted}>
          {m.product.barcode} · {m.product.unit}
          {locCode && stockQty != null ? ` · ${locCode}: ${formatQty(stockQty)}` : ''}
          {m.learned ? ' · picked before for this text' : ''}
        </Text>
      </View>
      <Text style={{ color: colors.text, fontWeight: '700' }}>{pct}%</Text>
    </Pressable>
  );
}
