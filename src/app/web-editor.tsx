import { router, useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, useWindowDimensions, View } from 'react-native';
import { Button, Card, Chip, styles, Text } from '../components/ui';
import {
  CatalogWeightGrid,
  diffProductDraft,
  type ProductCellDraft,
} from '../components/webEditor/CatalogWeightGrid';
import { GuidedImportExportHub, type GuidedAction } from '../components/webEditor/GuidedImportExportHub';
import { buildOpnameDiffAndRows, OpnameBulkGrid } from '../components/webEditor/OpnameBulkGrid';
import {
  buildRecognitionDiffAndPayload,
  emptyRecognitionDraftState,
  RecognitionBulkTab,
  type RecognitionDraftState,
} from '../components/webEditor/RecognitionBulkTab';
import { ReviewChangesModal, type ReviewChangeRow } from '../components/webEditor/ReviewChangesModal';
import {
  bulkUpdateProducts,
  bulkUpsertRecognition,
  canUseWebEditor,
  getMyTeam,
  importAdjustments,
  listAllDailyJournal,
  listAllHistory,
  listAllShortages,
  listAllTransfers,
  listExtractedCustomers,
  listLocations,
  listMyStock,
  listProducts,
} from '../lib/api';
import { useAuth, useRole } from '../lib/auth';
import { buildCsv, formatLocalDate } from '../lib/docTime';
import { CSV_MIME, saveAndShareBytes, XLSX_MIME } from '../lib/fileDownload';
import { notifyRecognitionChanged, useRecognition } from '../lib/recognition';
import { can, DESKTOP_WEB_MIN_WIDTH, isDesktopWeb } from '../lib/roles';
import { colors, fs } from '../lib/theme';
import type {
  BulkProductUpdateInput,
  DailyJournalRow,
  ExtractedCustomerRow,
  Location,
  MovementRow,
  Product,
  StockRow,
  StockShortageRow,
  Transfer,
} from '../lib/types';
import {
  buildEditableCatalogSheet,
  buildEditableCatalogWorkbook,
  buildOpnameTemplateWorkbook,
  buildRecognitionWorkbook,
  buildUpdateTemplateWorkbook,
  howToReadEditSheetSpec,
} from '../lib/webEditor';
import { writeMultiSheetXlsx } from '../lib/xlsx';

type EditorTab = 'catalog' | 'recognition' | 'opname' | 'guided';

export default function DesktopWebEditorScreen() {
  const role = useRole();
  const { profile } = useAuth();
  const { width } = useWindowDimensions();
  const desktop = isDesktopWeb(Platform.OS, width);
  const roleAllowed = can.webEditor(role, profile?.can_web_editor);

  const { data: recData, dict, config, docTypes, reload: reloadRec } = useRecognition();

  const [serverAllowed, setServerAllowed] = useState<boolean | null>(null);
  const [teamName, setTeamName] = useState('Stock Oversee');
  const [products, setProducts] = useState<Product[]>([]);
  const [stock, setStock] = useState<StockRow[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [movements, setMovements] = useState<MovementRow[]>([]);
  const [shortages, setShortages] = useState<StockShortageRow[]>([]);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [journalRows, setJournalRows] = useState<DailyJournalRow[]>([]);
  const [customers, setCustomers] = useState<ExtractedCustomerRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null);

  const [activeTab, setActiveTab] = useState<EditorTab>('catalog');
  const [openMenu, setOpenMenu] = useState<'export' | 'import' | null>(null);
  const [filteredCatalog, setFilteredCatalog] = useState<Product[]>([]);

  // Staged edits across tabs
  const [productDrafts, setProductDrafts] = useState<Map<string, ProductCellDraft>>(new Map());
  const [recDraft, setRecDraft] = useState<RecognitionDraftState>(emptyRecognitionDraftState);
  const [opnameDrafts, setOpnameDrafts] = useState<Map<string, string>>(new Map());
  const [opnameNotes, setOpnameNotes] = useState<Map<string, string>>(new Map());
  const [defaultOpnameNote, setDefaultOpnameNote] = useState('Stock Opname');

  // Review confirmation modal state
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewScope, setReviewScope] = useState<'catalog' | 'recognition' | 'opname'>('catalog');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Guided Hub triggers from top-right Import menu
  const [guidedAction, setGuidedAction] = useState<GuidedAction>('update_catalog');
  const [guidedStep, setGuidedStep] = useState<1 | 2 | 3 | 4>(1);
  const [focusPasteNonce, setFocusPasteNonce] = useState(0);
  const [pickFileNonce, setPickFileNonce] = useState(0);

  const loadAll = useCallback(async () => {
    if (!desktop || !roleAllowed) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const okServer = await canUseWebEditor();
      setServerAllowed(okServer);
      if (!okServer) {
        setLoading(false);
        return;
      }
      const [team, prods, st, locs, moves, sh, tr, dj, cust] = await Promise.all([
        getMyTeam().catch(() => null),
        listProducts(),
        listMyStock(),
        listLocations(true),
        listAllHistory({}).catch(() => []),
        listAllShortages({}).catch(() => []),
        listAllTransfers({}).catch(() => []),
        listAllDailyJournal({}).catch(() => []),
        listExtractedCustomers({}).catch(() => []),
      ]);
      await reloadRec();
      if (team?.name) setTeamName(team.name);
      setProducts(prods);
      setStock(st);
      setLocations(locs);
      setMovements(moves);
      setShortages(sh);
      setTransfers(tr);
      setJournalRows(dj);
      setCustomers(cust);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [desktop, roleAllowed, reloadRec]);

  useFocusEffect(
    useCallback(() => {
      void loadAll();
    }, [loadAll]),
  );

  // Compute stock aggregations
  const { stockByProductId, lowStockProductIds, stockByLocProd } = useMemo(() => {
    const byProd = new Map<string, number>();
    const low = new Set<string>();
    const byLocProd = new Map<string, StockRow>();
    for (const s of stock) {
      byProd.set(s.product_id, (byProd.get(s.product_id) ?? 0) + Number(s.qty || 0));
      if (s.is_low) low.add(s.product_id);
      byLocProd.set(`${s.location_id}|${s.product_id}`, s);
    }
    return { stockByProductId: byProd, lowStockProductIds: low, stockByLocProd: byLocProd };
  }, [stock]);

  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  // Compute diffs per tab
  const catalogDiff = useMemo(() => {
    const reviewRows: ReviewChangeRow[] = [];
    const updates: BulkProductUpdateInput[] = [];
    const errors: string[] = [];
    for (const [id, d] of productDrafts.entries()) {
      const p = productById.get(id);
      if (!p) continue;
      const res = diffProductDraft(p, d, dict);
      if (res.error) errors.push(res.error);
      if (res.patch) {
        updates.push(res.patch);
        reviewRows.push({
          key: p.id,
          code: p.barcode,
          name: p.name,
          badges: res.changes,
          before: res.before,
          after: res.after,
        });
      }
    }
    return { reviewRows, updates, errors };
  }, [productDrafts, productById, dict]);

  const recDiff = useMemo(
    () => buildRecognitionDiffAndPayload(recDraft, recData, config, docTypes, products),
    [recDraft, recData, config, docTypes, products],
  );

  const opnameDiff = useMemo(
    () =>
      buildOpnameDiffAndRows(
        opnameDrafts,
        opnameNotes,
        defaultOpnameNote,
        products,
        locations,
        stockByLocProd,
      ),
    [opnameDrafts, opnameNotes, defaultOpnameNote, products, locations, stockByLocProd],
  );

  const activeScopeCount =
    activeTab === 'catalog'
      ? catalogDiff.reviewRows.length
      : activeTab === 'recognition'
        ? recDiff.reviewRows.length
        : activeTab === 'opname'
          ? opnameDiff.reviewRows.length
          : 0;

  const totalPendingCount =
    catalogDiff.reviewRows.length + recDiff.reviewRows.length + opnameDiff.reviewRows.length;

  // Hard Gate 1: Desktop PC Web >= 1024px Only (Native Android/iOS & mobile web blocked)
  if (!desktop) {
    return (
      <View style={[styles.screen, { justifyContent: 'center', alignItems: 'center', padding: 24 }]}>
        <Card style={{ maxWidth: 480, width: '100%', gap: 12 }}>
          <Text style={[styles.title, { color: colors.warn }]}>Desktop PC Web only</Text>
          <Text style={{ color: colors.text }}>
            The Bulk Editor &amp; Item Weight workspace is restricted to Desktop PC Web browsers (minimum{' '}
            {DESKTOP_WEB_MIN_WIDTH}px width) to prevent accidental mass edits on small screens.
          </Text>
          <Text style={styles.muted}>
            {Platform.OS === 'web'
              ? `Current viewport width: ${Math.round(width)}px (needs ${DESKTOP_WEB_MIN_WIDTH}px+).`
              : 'Mobile app builds do not run the Desktop Bulk Editor.'}
          </Text>
          <Button title="Back" onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
        </Card>
      </View>
    );
  }

  // Hard Gate 2: Database-enforced Designated Role Only (Owner or designated Oversee with can_web_editor=true)
  if (!roleAllowed || serverAllowed === false) {
    return (
      <View style={[styles.screen, { justifyContent: 'center', alignItems: 'center', padding: 24 }]}>
        <Card style={{ maxWidth: 500, width: '100%', gap: 12 }}>
          <Text style={[styles.title, { color: colors.out }]}>Desktop Editor Access Restricted</Text>
          <Text style={{ color: colors.text }}>
            Only the Team Owner or an Oversee supervisor granted &quot;Allow Desktop Web Editor&quot; in Team settings can
            access this workspace.
          </Text>
          <Button title="Back" onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
        </Card>
      </View>
    );
  }

  function discardActiveTab() {
    if (activeTab === 'catalog') setProductDrafts(new Map());
    else if (activeTab === 'recognition') setRecDraft(emptyRecognitionDraftState());
    else if (activeTab === 'opname') {
      setOpnameDrafts(new Map());
      setOpnameNotes(new Map());
    }
    setBanner({ ok: true, text: 'Discarded unsaved edits on this tab.' });
  }

  function openReviewModal() {
    setSaveError(null);
    if (activeTab === 'catalog') {
      if (catalogDiff.errors.length) {
        setBanner({ ok: false, text: catalogDiff.errors[0] });
        return;
      }
      setReviewScope('catalog');
      setReviewOpen(true);
    } else if (activeTab === 'recognition') {
      if (recDiff.errors.length) {
        setBanner({ ok: false, text: recDiff.errors[0] });
        return;
      }
      setReviewScope('recognition');
      setReviewOpen(true);
    } else if (activeTab === 'opname') {
      if (opnameDiff.errors.length) {
        setBanner({ ok: false, text: opnameDiff.errors[0] });
        return;
      }
      setReviewScope('opname');
      setReviewOpen(true);
    }
  }

  async function confirmAndApplySave() {
    setSaving(true);
    setSaveError(null);
    try {
      if (reviewScope === 'catalog') {
        let updatedTotal = 0;
        let famTotal = 0;
        for (let i = 0; i < catalogDiff.updates.length; i += 500) {
          const res = await bulkUpdateProducts(catalogDiff.updates.slice(i, i + 500));
          updatedTotal += res.updated_count;
          famTotal += res.family_propagated_count;
        }
        setProductDrafts(new Map());
        setBanner({
          ok: true,
          text: `Saved ${updatedTotal} catalog item(s)${
            famTotal ? ` + propagated weight to ${famTotal} grade sibling(s)` : ''
          }.`,
        });
      } else if (reviewScope === 'recognition') {
        const res = await bulkUpsertRecognition(recDiff.payload);
        notifyRecognitionChanged();
        setRecDraft(emptyRecognitionDraftState());
        setBanner({
          ok: true,
          text: `Recognition saved: ${res.categories_saved} categories, ${res.terms_saved} terms, ${res.aliases_saved} aliases saved · ${
            res.categories_deleted + res.terms_deleted + res.aliases_deleted
          } deleted.`,
        });
      } else if (reviewScope === 'opname') {
        const note = defaultOpnameNote.trim() || 'Stock Opname';
        let adjCount = 0;
        let unchCount = 0;
        for (let i = 0; i < opnameDiff.adjustRows.length; i += 500) {
          const res = await importAdjustments(opnameDiff.adjustRows.slice(i, i + 500), note);
          adjCount += res.adjusted;
          unchCount += res.unchanged;
        }
        setOpnameDrafts(new Map());
        setOpnameNotes(new Map());
        setBanner({
          ok: true,
          text: `Committed ${adjCount} audited Stock Opname adjustment(s) (${unchCount} unchanged) · tagged "Updated with WEB (ADJUST)".`,
        });
      }
      setReviewOpen(false);
      await loadAll();
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  // Export & Import Top-Right Dropdown Handlers
  async function exportFiltered(fmt: 'xlsx' | 'csv') {
    setOpenMenu(null);
    const source = filteredCatalog.length ? filteredCatalog : products;
    const spec = buildEditableCatalogSheet(source, stockByProductId, dict, 'Filtered Catalog');
    const stamp = formatLocalDate();
    if (fmt === 'csv') {
      await saveAndShareBytes(`catalog-filtered-${stamp}.csv`, buildCsv(spec.rows), CSV_MIME);
    } else {
      await saveAndShareBytes(
        `catalog-filtered-${stamp}.xlsx`,
        writeMultiSheetXlsx([spec, howToReadEditSheetSpec()]),
        XLSX_MIME,
      );
    }
  }

  async function exportFullCatalog() {
    setOpenMenu(null);
    const bytes = buildEditableCatalogWorkbook(products, stockByProductId, dict);
    await saveAndShareBytes(`catalog-full-editable-${formatLocalDate()}.xlsx`, bytes, XLSX_MIME);
  }

  async function exportRecognitionBook() {
    setOpenMenu(null);
    const bytes = buildRecognitionWorkbook(recData, products);
    await saveAndShareBytes(`table-recognition-${formatLocalDate()}.xlsx`, bytes, XLSX_MIME);
  }

  async function downloadMenuTemplate(kind: 'blank_catalog' | 'prefilled_catalog' | 'opname') {
    setOpenMenu(null);
    const stamp = formatLocalDate();
    if (kind === 'opname') {
      const bytes = buildOpnameTemplateWorkbook(products, stock, locations, dict, { prefill: true });
      await saveAndShareBytes(`stock-opname-template-${stamp}.xlsx`, bytes, XLSX_MIME);
    } else {
      const bytes = buildUpdateTemplateWorkbook(products, stockByProductId, dict, kind === 'prefilled_catalog');
      await saveAndShareBytes(
        kind === 'prefilled_catalog' ? `catalog-prefilled-${stamp}.xlsx` : 'catalog-blank-template.xlsx',
        bytes,
        XLSX_MIME,
      );
    }
  }

  const modalRows =
    reviewScope === 'catalog'
      ? catalogDiff.reviewRows
      : reviewScope === 'recognition'
        ? recDiff.reviewRows
        : opnameDiff.reviewRows;

  return (
    <View style={[styles.screen, { position: 'relative' }]}>
      {/* Persistent Desktop Top Header + Export / Import Action Bar */}
      <View
        style={{
          backgroundColor: colors.card,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          paddingHorizontal: 20,
          paddingVertical: 12,
          gap: 10,
          zIndex: 40,
        }}
      >
        <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }]}>
          <View style={[styles.row, { alignItems: 'center', gap: 12 }]}>
            <Button
              title="← App"
              variant="outline"
              onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
            />
            <View>
              <Text style={{ fontSize: fs(19), fontWeight: '800', color: colors.text }}>
                Desktop Bulk Editor &amp; Weights — {teamName}
              </Text>
              <Text style={styles.muted}>
                Desktop PC Web Only · Role: {role?.toUpperCase()} · {products.length} SKUs · {totalPendingCount} total staged change
                {totalPendingCount === 1 ? '' : 's'}
              </Text>
            </View>
          </View>

          <View style={[styles.row, { alignItems: 'center', gap: 8, position: 'relative' }]}>
            {/* Export Dropdown */}
            <View style={{ position: 'relative', zIndex: 60 }}>
              <Button
                title="Export ▾"
                variant="outline"
                onPress={() => setOpenMenu((m) => (m === 'export' ? null : 'export'))}
              />
              {openMenu === 'export' && (
                <Card
                  style={{
                    position: 'absolute',
                    top: 46,
                    right: 0,
                    width: 310,
                    gap: 6,
                    padding: 10,
                    zIndex: 99,
                    borderColor: colors.primary,
                    elevation: 6,
                  }}
                >
                  <Button title="Current Filtered View (.xlsx)" variant="outline" onPress={() => exportFiltered('xlsx')} />
                  <Button title="Current Filtered View (.csv)" variant="outline" onPress={() => exportFiltered('csv')} />
                  <Button title="Full Editable Catalog + Weights (.xlsx)" variant="outline" onPress={exportFullCatalog} />
                  <Button title="Table Recognition Sheet (.xlsx)" variant="outline" onPress={exportRecognitionBook} />
                  <Button
                    title="Open CSO 6-Sheet Audit Extract →"
                    onPress={() => {
                      setOpenMenu(null);
                      router.push('/export');
                    }}
                  />
                </Card>
              )}
            </View>

            {/* Import Dropdown */}
            <View style={{ position: 'relative', zIndex: 60 }}>
              <Button
                title="Import ▾"
                variant="outline"
                onPress={() => setOpenMenu((m) => (m === 'import' ? null : 'import'))}
              />
              {openMenu === 'import' && (
                <Card
                  style={{
                    position: 'absolute',
                    top: 46,
                    right: 0,
                    width: 310,
                    gap: 6,
                    padding: 10,
                    zIndex: 99,
                    borderColor: colors.primary,
                    elevation: 6,
                  }}
                >
                  <Button
                    title="Download Template (Blank Catalog)"
                    variant="outline"
                    onPress={() => downloadMenuTemplate('blank_catalog')}
                  />
                  <Button
                    title="Download Pre-Filled Catalog (.xlsx)"
                    variant="outline"
                    onPress={() => downloadMenuTemplate('prefilled_catalog')}
                  />
                  <Button
                    title="Download Pre-Filled Opname (.xlsx)"
                    variant="outline"
                    onPress={() => downloadMenuTemplate('opname')}
                  />
                  <Button
                    title="Upload .xlsx / .csv File..."
                    onPress={() => {
                      setOpenMenu(null);
                      setGuidedAction('update_catalog');
                      setGuidedStep(2);
                      setActiveTab('guided');
                      setPickFileNonce((n) => n + 1);
                    }}
                  />
                  <Button
                    title="Paste from Excel / Google Sheets"
                    onPress={() => {
                      setOpenMenu(null);
                      setGuidedAction('update_catalog');
                      setGuidedStep(2);
                      setActiveTab('guided');
                      setFocusPasteNonce((n) => n + 1);
                    }}
                  />
                </Card>
              )}
            </View>

            {activeTab !== 'guided' && activeScopeCount > 0 && (
              <>
                <Button title="Discard" variant="outline" color={colors.muted} onPress={discardActiveTab} />
                <Button title={`Review & Save (${activeScopeCount})`} onPress={openReviewModal} />
              </>
            )}

            <Button title="Reload" variant="outline" onPress={() => void loadAll()} />
          </View>
        </View>

        {/* 4 Workspace Tabs */}
        <View style={styles.chipRow}>
          <Chip
            label={`1. Catalog, Massive Labels & Weight (${catalogDiff.reviewRows.length})`}
            active={activeTab === 'catalog'}
            onPress={() => {
              setOpenMenu(null);
              setActiveTab('catalog');
            }}
          />
          <Chip
            label={`2. Table Recognition Editor (${recDiff.reviewRows.length})`}
            active={activeTab === 'recognition'}
            onPress={() => {
              setOpenMenu(null);
              setActiveTab('recognition');
            }}
          />
          <Chip
            label={`3. Stock & Opname Grid (${opnameDiff.reviewRows.length})`}
            active={activeTab === 'opname'}
            onPress={() => {
              setOpenMenu(null);
              setActiveTab('opname');
            }}
          />
          <Chip
            label="4. Guided Import & Export Hub"
            active={activeTab === 'guided'}
            onPress={() => {
              setOpenMenu(null);
              setActiveTab('guided');
            }}
          />
        </View>
      </View>

      <Pressable style={{ flex: 1 }} onPress={() => openMenu && setOpenMenu(null)}>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 18, paddingBottom: 64, gap: 12 }}>
          {banner && (
            <Card style={{ borderColor: banner.ok ? colors.in : colors.out, padding: 12 }}>
              <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
                <Text style={{ color: banner.ok ? colors.in : colors.out, fontWeight: '700', flex: 1 }}>{banner.text}</Text>
                <Chip label="Dismiss" active={false} onPress={() => setBanner(null)} />
              </View>
            </Card>
          )}
          {error && (
            <Card style={{ borderColor: colors.out }}>
              <Text style={{ color: colors.out, fontWeight: '700' }}>{error}</Text>
            </Card>
          )}

          {loading ? (
            <View style={{ padding: 48, alignItems: 'center' }}>
              <ActivityIndicator size="large" color={colors.primary} />
            </View>
          ) : (
            <>
              {activeTab === 'catalog' && (
                <CatalogWeightGrid
                  products={products}
                  stockByProductId={stockByProductId}
                  lowStockProductIds={lowStockProductIds}
                  data={recData}
                  dict={dict}
                  drafts={productDrafts}
                  setDrafts={setProductDrafts}
                  onFilteredIdsChange={setFilteredCatalog}
                  onBanner={setBanner}
                />
              )}

              {activeTab === 'recognition' && (
                <RecognitionBulkTab
                  data={recData}
                  config={config}
                  docTypes={docTypes}
                  products={products}
                  draft={recDraft}
                  setDraft={setRecDraft}
                  onBanner={setBanner}
                />
              )}

              {activeTab === 'opname' && (
                <OpnameBulkGrid
                  products={products}
                  categories={recData.categories}
                  locations={locations}
                  stockByLocProd={stockByLocProd}
                  opnameDrafts={opnameDrafts}
                  setOpnameDrafts={setOpnameDrafts}
                  opnameNotes={opnameNotes}
                  setOpnameNotes={setOpnameNotes}
                  defaultNote={defaultOpnameNote}
                  setDefaultNote={setDefaultOpnameNote}
                />
              )}

              {activeTab === 'guided' && (
                <GuidedImportExportHub
                  teamName={teamName}
                  products={products}
                  stock={stock}
                  stockByProductId={stockByProductId}
                  stockByLocProd={stockByLocProd}
                  locations={locations}
                  movements={movements}
                  shortages={shortages}
                  transfers={transfers}
                  journalRows={journalRows}
                  customers={customers}
                  data={recData}
                  dict={dict}
                  action={guidedAction}
                  onActionChange={setGuidedAction}
                  step={guidedStep}
                  onStepChange={setGuidedStep}
                  focusPasteNonce={focusPasteNonce}
                  pickFileNonce={pickFileNonce}
                  onAfterApply={loadAll}
                  onBanner={setBanner}
                />
              )}
            </>
          )}
        </ScrollView>
      </Pressable>

      <ReviewChangesModal
        visible={reviewOpen}
        title={
          reviewScope === 'catalog'
            ? 'Review Catalog, Labels & Weight Changes'
            : reviewScope === 'recognition'
              ? 'Review Table Recognition Changes'
              : 'Review Audited Stock Opname Adjustments'
        }
        subtitle={
          reviewScope === 'opname'
            ? 'All stock counts are committed via import_adjustments and recorded in movements with "Updated with WEB (ADJUST)".'
            : 'All changes run in a single database transaction.'
        }
        rows={modalRows}
        busy={saving}
        error={saveError}
        onCancel={() => setReviewOpen(false)}
        onConfirm={() => void confirmAndApplySave()}
      />
    </View>
  );
}
