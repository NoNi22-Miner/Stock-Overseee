import { supabase } from './supabase';
import { FunctionsHttpError } from '@supabase/supabase-js';
import type { Role } from './roles';
import type { TeamTheme } from './theme';
import type {
  AppNotification,
  BatchDeleteProductsResult,
  BulkProductUpdateInput,
  BulkUpdateProductsResult,
  BulkUpsertRecognitionPayload,
  BulkUpsertRecognitionResult,
  Category,
  DailyJournalRow,
  DailyMovementTrend,
  DeleteProductResult,
  DriveMediaCategory,
  DriveMediaPhase,
  ExtractedCustomerRow,
  Location,
  LocationKind,
  MovementKind,
  MovementRow,
  Product,
  RecognitionConfig,
  ShortageStatus,
  StockRow,
  StockShortageRow,
  Team,
  TeamMember,
  Term,
  Transfer,
} from './types';
import type { JournalDirection } from './journalCode';
import { extractCustomersFromJournalRows } from './customerExport';

function check<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return res.data as T;
}

// Locations -------------------------------------------------------------------

export async function listLocations(includeInactive = false): Promise<Location[]> {
  return allRows<Location>((from, to) => {
    let q = supabase
      .from('locations')
      .select('id, code, name, kind, is_active, aliases')
      .order('created_at')
      .order('id')
      .range(from, to);
    if (!includeInactive) q = q.eq('is_active', true);
    return q;
  });
}

export async function addLocation(input: { code: string; name: string; kind: LocationKind }) {
  return check(
    await supabase
      .from('locations')
      .insert({ code: input.code.trim().toUpperCase(), name: input.name.trim(), kind: input.kind })
      .select()
      .single(),
  );
}

export async function setLocationActive(id: string, is_active: boolean) {
  check(await supabase.from('locations').update({ is_active }).eq('id', id));
}

/** Other spellings of a location on paperwork, e.g. "PNK IPS" for WRH. */
export async function setLocationAliases(id: string, aliases: string[]) {
  check(await supabase.from('locations').update({ aliases }).eq('id', id));
}

export async function updateLocation(
  id: string,
  patch: { name?: string; kind?: LocationKind; is_active?: boolean; aliases?: string[] },
) {
  const row: Record<string, unknown> = {};
  if (patch.name !== undefined) row.name = patch.name.trim();
  if (patch.kind !== undefined) row.kind = patch.kind;
  if (patch.is_active !== undefined) row.is_active = patch.is_active;
  if (patch.aliases !== undefined) row.aliases = patch.aliases;
  check(await supabase.from('locations').update(row).eq('id', id));
}

// Products --------------------------------------------------------------------

const PRODUCT_COLS =
  'id, barcode, name, unit, min_stock, weight_kg, is_active, category_id, structured, grade_id, brand_id, label_ids, mark_ids, size, grade_note';

function normalizeProduct(p: Product): Product {
  return {
    ...p,
    min_stock: Number(p.min_stock ?? 0),
    weight_kg: p.weight_kg == null ? null : Number(p.weight_kg),
  };
}

/** Reads every row of a query, 1000 at a time (the server's page limit). */
async function allRows<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
) {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const rows = check(await page(from, from + 999)) ?? [];
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

export async function listProducts(search = ''): Promise<Product[]> {
  const s = search.trim();
  const rows = await allRows<Product>((from, to) => {
    let q = supabase.from('products').select(PRODUCT_COLS).order('name').order('id').range(from, to);
    if (s) q = q.or(`name.ilike.%${escapeLike(s)}%,barcode.ilike.%${escapeLike(s)}%`);
    return q;
  });
  return rows.map(normalizeProduct);
}

export async function getProduct(id: string): Promise<Product> {
  return normalizeProduct(check(await supabase.from('products').select(PRODUCT_COLS).eq('id', id).single()));
}

export async function findProductByBarcode(barcode: string): Promise<Product | null> {
  const row = check(await supabase.from('products').select(PRODUCT_COLS).eq('barcode', barcode.trim()).maybeSingle());
  return row ? normalizeProduct(row) : null;
}

export type ProductInput = Omit<Product, 'id'>;

/** For a structured item the database builds the name from the parts; an empty code gets one (IT…). */
export async function saveProduct(id: string | null, input: ProductInput): Promise<Product> {
  const row = {
    barcode: input.barcode.trim() || null,
    name: input.name.trim() || 'item',
    unit: input.unit,
    min_stock: input.min_stock,
    ...('weight_kg' in input ? { weight_kg: input.weight_kg ?? null } : {}),
    is_active: input.is_active,
    category_id: input.category_id,
    structured: input.structured,
    grade_id: input.structured ? input.grade_id : null,
    brand_id: input.structured ? input.brand_id : null,
    label_ids: input.structured ? input.label_ids : [],
    mark_ids: input.structured ? input.mark_ids : [],
    size: input.structured ? input.size.map((s) => s.trim()).filter(Boolean) : [],
    // Left out when an older copy of the item has no remark yet, so a save does not wipe one.
    ...('grade_note' in input
      ? { grade_note: input.structured ? input.grade_note?.trim() || null : null }
      : {}),
  };
  const res = id
    ? await supabase.from('products').update(row).eq('id', id).select(PRODUCT_COLS).single()
    : await supabase.from('products').insert(row).select(PRODUCT_COLS).single();
  if (res.error?.code === '23505') {
    throw new Error(
      res.error.message.startsWith('This item already exists')
        ? res.error.message
        : 'Another item already uses this code / barcode.',
    );
  }
  return normalizeProduct(check(res));
}

export async function quickUpdateProduct(
  id: string,
  patch: {
    barcode?: string;
    name?: string;
    unit?: string;
    min_stock?: number;
    weight_kg?: number | null;
    is_active?: boolean;
    grade_note?: string | null;
  },
): Promise<Product> {
  const row: Record<string, unknown> = {};
  if (patch.barcode !== undefined) row.barcode = patch.barcode.trim() || null;
  if (patch.name !== undefined) row.name = patch.name.trim() || 'item';
  if (patch.unit !== undefined) row.unit = patch.unit;
  if (patch.min_stock !== undefined) row.min_stock = patch.min_stock;
  if (patch.weight_kg !== undefined) row.weight_kg = patch.weight_kg;
  if (patch.is_active !== undefined) row.is_active = patch.is_active;
  if (patch.grade_note !== undefined) row.grade_note = patch.grade_note?.trim() || null;
  const res = await supabase.from('products').update(row).eq('id', id).select(PRODUCT_COLS).single();
  if (res.error?.code === '23505') {
    throw new Error(
      res.error.message.startsWith('This item already exists')
        ? res.error.message
        : 'Another item already uses this code / barcode.',
    );
  }
  return normalizeProduct(check(res));
}

export async function deleteProduct(productId: string): Promise<DeleteProductResult> {
  const { data, error } = await supabase.rpc('delete_product', { p_product_id: productId });
  if (error) throw new Error(error.message);
  return data as DeleteProductResult;
}

export async function deleteProducts(productIds: string[]): Promise<BatchDeleteProductsResult> {
  const { data, error } = await supabase.rpc('delete_products', { p_product_ids: productIds });
  if (error) throw new Error(error.message);
  return data as BatchDeleteProductsResult;
}

// Stock -----------------------------------------------------------------------

const STOCK_COLS =
  'product_id, barcode, product_name, unit, min_stock, weight_kg, effective_weight_kg, location_id, location_code, location_name, qty, is_low';

export async function stockAtLocation(locationId: string, search = ''): Promise<StockRow[]> {
  const s = search.trim();
  // Every product at this location, including qty 0. The stock list hides those until a search;
  // a single page of 1000 would drop later names once the catalog is large.
  const rows = await allRows<StockRow>((from, to) => {
    let q = supabase
      .from('stock_overview')
      .select(STOCK_COLS)
      .eq('location_id', locationId)
      .order('product_name')
      .order('product_id')
      .range(from, to);
    if (s) q = q.or(`product_name.ilike.%${escapeLike(s)}%,barcode.ilike.%${escapeLike(s)}%`);
    return q;
  });
  return rows.map(normalizeStock);
}

export async function stockForProduct(productId: string): Promise<StockRow[]> {
  return stockForProducts([productId]);
}

export async function stockForProducts(ids: string[]): Promise<StockRow[]> {
  if (!ids.length) return [];
  const rows = await allRows<StockRow>((from, to) =>
    supabase
      .from('stock_overview')
      .select(STOCK_COLS)
      .in('product_id', ids)
      .order('product_id')
      .order('location_id')
      .range(from, to),
  );
  return rows.map(normalizeStock);
}

export async function lowStockCounts(): Promise<Record<string, number>> {
  const rows = await listLowStock();
  const out: Record<string, number> = {};
  for (const r of rows) out[r.location_id] = (out[r.location_id] ?? 0) + 1;
  return out;
}

/** Locations at or below minimum, per product. Used by the home low-stock tile. */
export async function lowStockByProduct(): Promise<Record<string, number>> {
  const rows = await listLowStock();
  const out: Record<string, number> = {};
  for (const r of rows) out[r.product_id] = (out[r.product_id] ?? 0) + 1;
  return out;
}

async function listLowStock(): Promise<{ location_id: string; product_id: string }[]> {
  return allRows((from, to) =>
    supabase
      .from('stock_overview')
      .select('location_id, product_id')
      .eq('is_low', true)
      .order('location_id')
      .order('product_id')
      .range(from, to),
  );
}

// Movements -------------------------------------------------------------------

export async function recordMovement(input: {
  kind: Exclude<MovementKind, 'ADJUST'>;
  productId: string;
  qty: number;
  fromId?: string | null;
  toId?: string | null;
  note?: string;
}) {
  const { error } = await supabase.rpc('record_movement', {
    p_kind: input.kind,
    p_product_id: input.productId,
    p_qty: input.qty,
    p_from: input.fromId ?? null,
    p_to: input.toId ?? null,
    p_note: input.note ?? null,
  });
  if (error) throw new Error(error.message);
}

export async function recordAdjustment(input: {
  productId: string;
  locationId: string;
  newQty: number;
  note?: string;
  /** Count the version of the item with this grade (made if it does not exist yet). */
  grade?: { id: string | null };
  docType?: string | null;
  docNumber?: string | null;
  docAt?: string | null;
  journalCode?: string | null;
  containerNumber?: string | null;
  customerName?: string | null;
}): Promise<{ id: number | null }> {
  if (input.grade) {
    const { data, error } = await supabase.rpc('record_graded_adjustment', {
      p_product_id: input.productId,
      p_grade_id: input.grade.id,
      p_location_id: input.locationId,
      p_new_qty: input.newQty,
      p_note: input.note ?? null,
      p_doc_type: input.docType ?? null,
      p_doc_number: input.docNumber ?? null,
      p_doc_at: input.docAt ?? null,
      p_journal_code: input.journalCode ?? null,
      p_container_number: input.containerNumber ?? null,
      p_customer_name: input.customerName ?? null,
    });
    if (error) throw new Error(error.message);
    return { id: (data as { id?: number } | null)?.id ?? null };
  }
  const { data, error } = await supabase.rpc('record_adjustment', {
    p_product_id: input.productId,
    p_location_id: input.locationId,
    p_new_qty: input.newQty,
    p_note: input.note ?? null,
    p_doc_type: input.docType ?? null,
    p_doc_number: input.docNumber ?? null,
    p_doc_at: input.docAt ?? null,
    p_journal_code: input.journalCode ?? null,
    p_container_number: input.containerNumber ?? null,
    p_customer_name: input.customerName ?? null,
  });
  if (error) throw new Error(error.message);
  return { id: (data as { id?: number } | null)?.id ?? null };
}

function normalizeMovementRow(m: MovementRow): MovementRow {
  return {
    ...m,
    qty: Number(m.qty),
    qty_before: m.qty_before == null ? null : Number(m.qty_before),
    qty_after: m.qty_after == null ? null : Number(m.qty_after),
  };
}

export async function listHistory(opts: {
  locationId?: string | null;
  kind?: MovementKind | null;
  productId?: string | null;
  docType?: string | null;
  fromIso?: string | null;
  toIso?: string | null;
  limit?: number;
}): Promise<MovementRow[]> {
  let q = supabase.from('movement_history').select('*');
  if (opts.locationId) q = q.or(`from_location_id.eq.${opts.locationId},to_location_id.eq.${opts.locationId}`);
  if (opts.kind) q = q.eq('kind', opts.kind);
  if (opts.productId) q = q.eq('product_id', opts.productId);
  if (opts.docType) q = q.eq('doc_type', opts.docType);
  if (opts.fromIso) q = q.gte('created_at', opts.fromIso);
  if (opts.toIso) q = q.lte('created_at', opts.toIso);
  q = q.order('created_at', { ascending: false }).limit(opts.limit ?? 200);
  return (check(await q) as MovementRow[]).map(normalizeMovementRow);
}

/** Paged movement history extract for CSO reports. */
export async function listAllHistory(opts: {
  locationId?: string | null;
  kind?: MovementKind | null;
  docType?: string | null;
  fromIso?: string | null;
  toIso?: string | null;
} = {}): Promise<MovementRow[]> {
  const rows = await allRows<MovementRow>((from, to) => {
    let q = supabase.from('movement_history').select('*');
    if (opts.locationId) q = q.or(`from_location_id.eq.${opts.locationId},to_location_id.eq.${opts.locationId}`);
    if (opts.kind) q = q.eq('kind', opts.kind);
    if (opts.docType) q = q.eq('doc_type', opts.docType);
    if (opts.fromIso) q = q.gte('created_at', opts.fromIso);
    if (opts.toIso) q = q.lte('created_at', opts.toIso);
    return q.order('created_at', { ascending: false }).order('id', { ascending: false }).range(from, to);
  });
  return rows.map(normalizeMovementRow);
}

// Team & accounts -------------------------------------------------------------

const ROLE_ORDER: Record<Role, number> = { owner: 0, oversee: 1, staff: 2, onlooker: 3 };

export async function listTeam(): Promise<TeamMember[]> {
  const rows = await allRows<TeamMember>((from, to) =>
    supabase.from('team_presence').select('*').order('id').range(from, to),
  );
  return rows.sort(
    (a, b) =>
      Number(b.online) - Number(a.online) ||
      ROLE_ORDER[a.role] - ROLE_ORDER[b.role] ||
      (a.display_name || a.user_code || '').localeCompare(b.display_name || b.user_code || ''),
  );
}

export async function getTeamMember(id: string): Promise<TeamMember> {
  return check(await supabase.from('team_presence').select('*').eq('id', id).single());
}

type ManageUserBody =
  | {
      action: 'create';
      user_code: string;
      username: string;
      display_name: string;
      role: Role;
      password: string;
      can_transfer: boolean;
      can_web_editor?: boolean;
      all_locations: boolean;
      location_ids: string[];
    }
  | {
      action: 'update';
      user_id: string;
      user_code?: string;
      username?: string;
      display_name?: string;
      role?: Role;
      is_active?: boolean;
      can_transfer?: boolean;
      can_web_editor?: boolean;
      all_locations?: boolean;
      location_ids?: string[];
    }
  | { action: 'set_password'; user_id: string; password: string }
  | { action: 'delete'; user_id: string }
  | { action: 'delete_team'; confirm_name: string };

/** Team Leader-only account changes, done by the "manage-users" Edge Function. */
export async function manageUser(body: ManageUserBody): Promise<{ ok: true; id?: string }> {
  const { data, error } = await supabase.functions.invoke('manage-users', { body });
  if (error) {
    if (error instanceof FunctionsHttpError) {
      const payload = await error.context.json().catch(() => null);
      throw new Error(payload?.error ?? error.message);
    }
    throw new Error(error.message);
  }
  return data;
}

// Helpers ---------------------------------------------------------------------

function normalizeStock(r: StockRow): StockRow {
  return {
    ...r,
    qty: Number(r.qty),
    min_stock: Number(r.min_stock),
    weight_kg: r.weight_kg == null ? null : Number(r.weight_kg),
    effective_weight_kg:
      r.effective_weight_kg != null
        ? Number(r.effective_weight_kg)
        : r.weight_kg != null
          ? Number(r.weight_kg)
          : r.unit?.trim().toUpperCase() === 'KG'
            ? 1
            : 0,
  };
}

// Keep user text from breaking PostgREST's or() filter syntax.
function escapeLike(s: string) {
  return s.replace(/[%_,()*\\]/g, ' ');
}

export function formatQty(n: number) {
  return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

// Login & teams ---------------------------------------------------------------

/** Turns what was typed in the login box (UserID, Username or email) into the Auth email. */
export async function resolveLogin(identifier: string): Promise<string> {
  const { data, error } = await supabase.rpc('resolve_login', { p_identifier: identifier });
  if (error) throw new Error(error.message);
  return data as string;
}

export type SignupPolicy = 'open' | 'invite' | 'closed';

/** Workplace signup mode enforced by Postgres (`open`, `invite`, or `closed`). */
export async function getSignupPolicy(): Promise<SignupPolicy> {
  try {
    const { data, error } = await supabase.rpc('signup_policy');
    if (error) return 'closed';
    if (data === 'open' || data === 'invite' || data === 'closed') return data;
    return 'closed';
  } catch {
    return 'closed';
  }
}

export async function createTeam(teamName: string, displayName: string, inviteCode?: string | null): Promise<string> {
  const { data, error } = await supabase.rpc('create_team', {
    p_team_name: teamName,
    p_display_name: displayName,
    p_invite_code: inviteCode?.trim() || null,
  });
  if (error) throw new Error(error.message);
  return data as string;
}

export async function getMyTeam(): Promise<Team | null> {
  return check(
    await supabase.from('teams').select('id, name, default_grade_id, recognition_config, doc_types').maybeSingle(),
  );
}

/** Team Leader or Oversee: customize document initials (e.g. DO, TGO, OTC). */
export async function saveDocTypes(types: string[]): Promise<string[]> {
  const { data, error } = await supabase.rpc('set_team_doc_types', { p_types: types });
  if (error) throw new Error(error.message);
  return (data ?? []) as string[];
}

/** Team Leader or Oversee: save scanner & recognition rules across the team. */
export async function saveRecognitionConfig(config: RecognitionConfig): Promise<RecognitionConfig> {
  const { data, error } = await supabase.rpc('set_recognition_config', { p_config: config });
  if (error) throw new Error(error.message);
  return data as RecognitionConfig;
}

/** Team Leader or Oversee. The grade named B is used while this is unset. */
export async function setDefaultGrade(gradeId: string) {
  const { error } = await supabase.rpc('set_default_grade', { p_grade_id: gradeId });
  if (error) throw new Error(error.message);
}

export async function renameTeam(id: string, name: string) {
  check(await supabase.from('teams').update({ name: name.trim() }).eq('id', id));
}

/** The team's name and branding / layout (see lib/theme.ts). */
export async function getTeamBrand(): Promise<{ id: string; name: string; theme: TeamTheme } | null> {
  return check(await supabase.from('teams').select('id, name, theme').maybeSingle());
}

/** Team Leader only (checked by the database). */
export async function saveTeamBrand(id: string, name: string, theme: TeamTheme) {
  check(await supabase.from('teams').update({ name: name.trim(), theme }).eq('id', id));
}

// Recognition Table: categories, grades, labels, brands, marks ---------------------------------

const CATEGORY_COLS = 'id, name, aliases, size_pattern, default_unit, target_grade_id';

export async function listCategories(): Promise<Category[]> {
  return allRows<Category>((from, to) =>
    supabase.from('categories').select(CATEGORY_COLS).order('name').order('id').range(from, to),
  );
}

function listError(e: { message: string; code?: string } | null, what: string) {
  if (!e) return;
  if (e.code === '23505') throw new Error(`A ${what} with that name already exists.`);
  throw new Error(e.message);
}

export type CategoryInput = Omit<Category, 'id'>;

export async function saveCategory(id: string | null, input: CategoryInput) {
  const row = {
    name: input.name.trim(),
    aliases: input.aliases,
    size_pattern: input.size_pattern,
    default_unit: input.default_unit,
    target_grade_id: input.target_grade_id,
  };
  const { error } = id
    ? await supabase.from('categories').update(row).eq('id', id)
    : await supabase.from('categories').insert(row);
  listError(error, 'category');
}

/** Refused while items still use it. Items not split into parts become uncategorized. */
export async function deleteCategory(id: string) {
  const { error } = await supabase.from('categories').delete().eq('id', id);
  listError(error, 'category');
}

export async function listTerms(): Promise<Term[]> {
  return allRows<Term>((from, to) =>
    supabase
      .from('recognition_terms')
      .select('id, kind, name, aliases, meaning, target_grade_id')
      .order('name')
      .order('id')
      .range(from, to),
  );
}

export async function saveTerm(id: string | null, input: Omit<Term, 'id'>) {
  const row = {
    kind: input.kind,
    name: input.name.trim(),
    aliases: input.aliases,
    meaning: input.meaning,
    target_grade_id: input.kind === 'grade' ? null : input.target_grade_id,
  };
  const { error } = id
    ? await supabase.from('recognition_terms').update(row).eq('id', id)
    : await supabase.from('recognition_terms').insert(row);
  listError(error, input.kind);
}

/** Refused while items still use it. */
export async function deleteTerm(id: string) {
  const { error } = await supabase.from('recognition_terms').delete().eq('id', id);
  listError(error, 'entry');
}

/** Learned spellings: text read from paper -> the item someone picked for it. */
export async function listSpellings(): Promise<{ spelling: string; product_id: string }[]> {
  return allRows((from, to) =>
    supabase.from('product_aliases').select('spelling, product_id').order('spelling').range(from, to),
  );
}

export async function saveSpelling(spelling: string, productId: string) {
  const { error } = await supabase
    .from('product_aliases')
    .upsert({ spelling, product_id: productId }, { onConflict: 'team_id,spelling' });
  if (error) throw new Error(error.message);
}

export async function deleteSpelling(spelling: string) {
  const { error } = await supabase.from('product_aliases').delete().eq('spelling', spelling);
  if (error) throw new Error(error.message);
}

export type ImportItem = {
  category: string;
  grade?: string | null;
  labels: string[];
  size: string[];
  brand?: string | null;
  marks: string[];
  unit: string;
  min_stock?: number;
  weight_kg?: number | null;
  barcode?: string | null;
  /** Opening on-hand quantity. Blank or 0 does not change stock. */
  qty?: number | null;
  /** Location code, name, or other spelling. Blank uses the team's warehouse. */
  location?: string | null;
  /** Kept on the item only when its grade is not the standard grade. */
  remark?: string | null;
};

/** Adds the items (and optionally missing categories / list entries); items that already exist are skipped. */
export async function importItems(items: ImportItem[], allowNewTerms = false) {
  const { data, error } = await supabase.rpc('import_items', {
    p_items: items,
    p_allow_new_terms: allowNewTerms,
  });
  if (error) throw new Error(error.message);
  return data as { added: number; skipped: number; stocked: number; new_list_entries: number };
}

export type ImportAdjustmentRow = {
  row?: number;
  product_id?: string;
  barcode?: string;
  name?: string;
  location_id?: string;
  location?: string;
  qty: number;
  note?: string;
};

export type ImportAdjustmentsResult = {
  adjusted: number;
  unchanged: number;
  not_found: number;
  errors: { row: number; name: string; reason: string }[];
};

/** Adjusts counted Stock Opname quantities on existing products ONLY (never duplicates items). */
export async function importAdjustments(rows: ImportAdjustmentRow[], note?: string): Promise<ImportAdjustmentsResult> {
  const { data, error } = await supabase.rpc('import_adjustments', {
    p_rows: rows,
    p_note: note ?? null,
  });
  if (error) throw new Error(error.message);
  return data as ImportAdjustmentsResult;
}

// Location access ----------------------------------------------------------------

/** Locations the signed-in member may use (all of them for the Team Leader). */
export async function myLocationIds(): Promise<string[]> {
  const { data, error } = await supabase.rpc('my_location_ids');
  if (error) throw new Error(error.message);
  return ((data ?? []) as (string | { my_location_ids: string })[]).map((r) =>
    typeof r === 'string' ? r : r.my_location_ids,
  );
}

// Transfers ------------------------------------------------------------------------

const num = (v: unknown) => (v == null ? null : Number(v));

function normalizeTransfer(t: Transfer): Transfer {
  return {
    ...t,
    qty_sent: Number(t.qty_sent),
    qty_received: num(t.qty_received),
    qty_returned: Number(t.qty_returned),
    qty_late: Number(t.qty_late),
    qty_lost: Number(t.qty_lost),
    qty_open: Number(t.qty_open),
  };
}

export async function listTransfers(opts: { status?: Transfer['status'][]; limit?: number } = {}) {
  let q = supabase
    .from('transfer_list')
    .select('*')
    .order('sent_at', { ascending: false })
    .limit(opts.limit ?? 200);
  if (opts.status?.length) q = q.in('status', opts.status);
  return (check(await q) as Transfer[]).map(normalizeTransfer);
}

/** Paged transfer list for CSO reports. */
export async function listAllTransfers(opts: { fromIso?: string | null; toIso?: string | null } = {}): Promise<Transfer[]> {
  const rows = await allRows<Transfer>((from, to) => {
    let q = supabase.from('transfer_list').select('*');
    if (opts.fromIso) q = q.gte('sent_at', opts.fromIso);
    if (opts.toIso) q = q.lte('sent_at', opts.toIso);
    return q.order('sent_at', { ascending: false }).order('id', { ascending: false }).range(from, to);
  });
  return rows.map(normalizeTransfer);
}

export async function getTransfer(id: string): Promise<Transfer> {
  return normalizeTransfer(check(await supabase.from('transfer_list').select('*').eq('id', id).single()));
}

export async function receiveTransfer(id: string, qty: number, note?: string) {
  const { error } = await supabase.rpc('receive_transfer', {
    p_transfer_id: id,
    p_qty_received: qty,
    p_note: note ?? null,
  });
  if (error) throw new Error(error.message);
}

export type ResolveOutcome = 'returned' | 'late' | 'lost';

export async function resolveTransfer(id: string, outcome: ResolveOutcome, qty: number, note?: string) {
  const { error } = await supabase.rpc('resolve_transfer', {
    p_transfer_id: id,
    p_outcome: outcome,
    p_qty: qty,
    p_note: note ?? null,
  });
  if (error) throw new Error(error.message);
}

// Notifications -----------------------------------------------------------------

export async function listNotifications(limit = 100): Promise<AppNotification[]> {
  return check(
    await supabase
      .from('notifications')
      .select('id, kind, title, body, data, created_at, read_at')
      .order('created_at', { ascending: false })
      .limit(limit),
  );
}

export async function unreadNotificationCount(): Promise<number> {
  const { count, error } = await supabase
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .is('read_at', null);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/** Mark the given notifications (or all when omitted) as read. */
export async function markNotificationsRead(ids?: number[]) {
  const { error } = await supabase.rpc('mark_notifications_read', { p_ids: ids ?? null });
  if (error) throw new Error(error.message);
}

export async function setNotifyChanges(on: boolean) {
  const { error } = await supabase.rpc('set_my_notify_changes', { p_on: on });
  if (error) throw new Error(error.message);
}

/** All stock rows the member may see (every product × their locations), for the offline copy. */
export async function listMyStock(): Promise<StockRow[]> {
  const rows = await allRows<StockRow>((from, to) =>
    supabase
      .from('stock_overview')
      .select(STOCK_COLS)
      .order('product_id')
      .order('location_id')
      .range(from, to),
  );
  return rows.map(normalizeStock);
}

// Stock Consolidation (shortages from minus-stock protection) ----------------

function normalizeShortage(s: StockShortageRow): StockShortageRow {
  return {
    ...s,
    requested_qty: Number(s.requested_qty),
    deducted_qty: Number(s.deducted_qty),
    missing_qty: Number(s.missing_qty),
  };
}

export async function listStockShortages(opts: { status?: ShortageStatus[]; limit?: number } = {}) {
  let q = supabase
    .from('stock_shortages_list')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(opts.limit ?? 200);
  if (opts.status?.length) q = q.in('status', opts.status);
  return (check(await q) as StockShortageRow[]).map(normalizeShortage);
}

/** Paged Consolidation shortage log for CSO reports. */
export async function listAllShortages(opts: { status?: ShortageStatus[]; fromIso?: string | null; toIso?: string | null } = {}): Promise<StockShortageRow[]> {
  const rows = await allRows<StockShortageRow>((from, to) => {
    let q = supabase.from('stock_shortages_list').select('*');
    if (opts.status?.length) q = q.in('status', opts.status);
    if (opts.fromIso) q = q.gte('created_at', opts.fromIso);
    if (opts.toIso) q = q.lte('created_at', opts.toIso);
    return q.order('created_at', { ascending: false }).order('id', { ascending: false }).range(from, to);
  });
  return rows.map(normalizeShortage);
}

export async function openShortageCount(): Promise<number> {
  const { count, error } = await supabase
    .from('stock_shortages')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'open');
  if (error) return 0;
  return count ?? 0;
}

export type ShortageResolveMode = 'deduct_remaining' | 'mark_counted' | 'dismiss';

export async function resolveStockShortage(id: string, mode: ShortageResolveMode, note?: string): Promise<StockShortageRow> {
  const { data, error } = await supabase.rpc('resolve_stock_shortage', {
    p_shortage_id: id,
    p_mode: mode,
    p_note: note ?? null,
  });
  if (error) throw new Error(error.message);
  return normalizeShortage(data as StockShortageRow);
}

// Daily Journal, Staff-ID Codes, Graph Trends & Drive Media ------------------

export async function getNextJournalSeq(prefix: string): Promise<number> {
  const { data, error } = await supabase.rpc('get_next_journal_seq', { p_prefix: prefix });
  if (error) return 1;
  const n = Number(data);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function normalizeJournalRow(r: DailyJournalRow): DailyJournalRow {
  return {
    ...r,
    qty: Number(r.qty ?? 0),
    drive_photos: Array.isArray(r.drive_photos) ? r.drive_photos : [],
  };
}

export async function listDailyJournal(
  opts: {
    locationId?: string | null;
    direction?: 'IN' | 'OUT' | 'TRANSFER' | 'ADJUST' | 'JOURNAL' | null;
    status?: 'pending' | 'finished' | null;
    fromIso?: string | null;
    toIso?: string | null;
    limit?: number;
  } = {},
): Promise<DailyJournalRow[]> {
  let q = supabase.from('daily_journal_rows').select('*');
  if (opts.locationId) {
    q = q.or(`location_id.eq.${opts.locationId},to_location_id.eq.${opts.locationId}`);
  }
  if (opts.direction) q = q.eq('direction', opts.direction);
  if (opts.status) q = q.eq('status', opts.status);
  if (opts.fromIso) q = q.gte('journal_at', opts.fromIso);
  if (opts.toIso) q = q.lte('journal_at', opts.toIso);
  q = q.order('journal_at', { ascending: false }).limit(opts.limit ?? 300);
  return (check(await q) as DailyJournalRow[]).map(normalizeJournalRow);
}

export async function listAllDailyJournal(
  opts: {
    locationId?: string | null;
    direction?: 'IN' | 'OUT' | 'TRANSFER' | 'ADJUST' | 'JOURNAL' | null;
    status?: 'pending' | 'finished' | null;
    fromIso?: string | null;
    toIso?: string | null;
  } = {},
): Promise<DailyJournalRow[]> {
  const rows = await allRows<DailyJournalRow>((from, to) => {
    let q = supabase.from('daily_journal_rows').select('*');
    if (opts.locationId) {
      q = q.or(`location_id.eq.${opts.locationId},to_location_id.eq.${opts.locationId}`);
    }
    if (opts.direction) q = q.eq('direction', opts.direction);
    if (opts.status) q = q.eq('status', opts.status);
    if (opts.fromIso) q = q.gte('journal_at', opts.fromIso);
    if (opts.toIso) q = q.lte('journal_at', opts.toIso);
    return q.order('journal_at', { ascending: false }).order('row_uid', { ascending: false }).range(from, to);
  });
  return rows.map(normalizeJournalRow);
}

export async function listMovementTrends(opts: {
  fromIso: string;
  toIso: string;
  tz: string;
  locationId?: string | null;
}): Promise<DailyMovementTrend[]> {
  const { data, error } = await supabase.rpc('movement_daily_trends', {
    p_from: opts.fromIso,
    p_to: opts.toIso,
    p_tz: opts.tz,
    p_location_id: opts.locationId ?? null,
  });
  if (error) throw new Error(error.message);
  return ((data ?? []) as DailyMovementTrend[]).map((r) => ({
    day: String(r.day),
    in_qty: Number(r.in_qty ?? 0),
    out_qty: Number(r.out_qty ?? 0),
    transfer_qty: Number(r.transfer_qty ?? 0),
    adjust_qty: Number(r.adjust_qty ?? 0),
    in_moves: Number(r.in_moves ?? 0),
    out_moves: Number(r.out_moves ?? 0),
    transfer_moves: Number(r.transfer_moves ?? 0),
    adjust_moves: Number(r.adjust_moves ?? 0),
    total_moves: Number(r.total_moves ?? 0),
  }));
}

export async function upsertDriveMedia(input: {
  clientId: string;
  locationId: string | null;
  journalCode?: string | null;
  photoCode?: string | null;
  category: DriveMediaCategory;
  direction: JournalDirection;
  phase: DriveMediaPhase;
  customerName?: string | null;
  containerNumber?: string | null;
  truckPlate?: string | null;
  itemName?: string | null;
  qty?: number | null;
  unit?: string | null;
  overcamJobId?: string | null;
  movementId?: number | null;
  transferId?: string | null;
  docType?: string | null;
  docNumber?: string | null;
  jobRef?: string | null;
  filename: string;
  capturedAt: string;
  driveFileId?: string | null;
  driveFolderUrl?: string | null;
  driveWebViewLink?: string | null;
  uploadStatus: 'pending' | 'uploaded' | 'failed';
  lastError?: string | null;
  note?: string | null;
}): Promise<void> {
  const { error } = await supabase.rpc('upsert_drive_media', {
    p_client_id: input.clientId,
    p_location_id: input.locationId,
    p_journal_code: input.journalCode ?? null,
    p_photo_code: input.photoCode ?? null,
    p_category: input.category,
    p_direction: input.direction,
    p_phase: input.phase,
    p_customer_name: input.customerName ?? null,
    p_container_number: input.containerNumber ?? null,
    p_truck_plate: input.truckPlate ?? null,
    p_item_name: input.itemName ?? null,
    p_qty: input.qty ?? null,
    p_unit: input.unit ?? null,
    p_overcam_job_id: input.overcamJobId ?? null,
    p_movement_id: input.movementId ?? null,
    p_transfer_id: input.transferId ?? null,
    p_doc_type: input.docType ?? null,
    p_doc_number: input.docNumber ?? null,
    p_job_ref: input.jobRef ?? null,
    p_filename: input.filename,
    p_captured_at: input.capturedAt,
    p_drive_file_id: input.driveFileId ?? null,
    p_drive_folder_url: input.driveFolderUrl ?? null,
    p_drive_web_view_link: input.driveWebViewLink ?? null,
    p_upload_status: input.uploadStatus,
    p_last_error: input.lastError ?? null,
    p_note: input.note ?? null,
  });
  if (error) throw new Error(error.message);
}

export async function uploadPhotoToOwnerDrive(input: {
  clientId?: string;
  monthFolder: string;
  dayFolder: string;
  jobFolder: string;
  fileName: string;
  imageBase64: string;
  category?: DriveMediaCategory;
  direction?: JournalDirection;
  phase?: DriveMediaPhase;
  journalCode?: string | null;
  photoCode?: string | null;
  description?: string | null;
  locationId?: string | null;
  customerName?: string | null;
  containerNumber?: string | null;
  truckPlate?: string | null;
  itemName?: string | null;
  qty?: number | null;
  unit?: string | null;
  overcamJobId?: string | null;
  movementId?: number | null;
  transferId?: string | null;
  docType?: string | null;
  docNumber?: string | null;
  jobRef?: string | null;
  capturedAt?: string | null;
  note?: string | null;
}): Promise<{
  ok?: boolean;
  skipped?: boolean;
  reason?: string;
  file_id?: string | null;
  drive_file_id?: string | null;
  web_view_link?: string | null;
  drive_web_view_link?: string | null;
  folder_url?: string | null;
  drive_folder_url?: string | null;
  photo_code?: string | null;
}> {
  const { data, error } = await supabase.functions.invoke('gdrive-upload', {
    body: {
      client_id: input.clientId ?? null,
      month_folder: input.monthFolder,
      day_folder: input.dayFolder,
      job_folder: input.jobFolder,
      file_name: input.fileName,
      image_base64: input.imageBase64,
      category: input.category ?? null,
      direction: input.direction ?? null,
      phase: input.phase ?? null,
      journal_code: input.journalCode ?? null,
      photo_code: input.photoCode ?? null,
      description: input.description ?? null,
      location_id: input.locationId ?? null,
      customer_name: input.customerName ?? null,
      container_number: input.containerNumber ?? null,
      truck_plate: input.truckPlate ?? null,
      item_name: input.itemName ?? null,
      qty: input.qty ?? null,
      unit: input.unit ?? null,
      overcam_job_id: input.overcamJobId ?? null,
      movement_id: input.movementId ?? null,
      transfer_id: input.transferId ?? null,
      doc_type: input.docType ?? null,
      doc_number: input.docNumber ?? null,
      job_ref: input.jobRef ?? null,
      captured_at: input.capturedAt ?? null,
      note: input.note ?? null,
    },
  });
  if (error) {
    if (error instanceof FunctionsHttpError) {
      const payload = await error.context.json().catch(() => null);
      throw new Error(payload?.error ?? error.message);
    }
    throw new Error(error.message);
  }
  return data;
}

export async function listExtractedCustomers(opts: {
  fromIso?: string | null;
  toIso?: string | null;
  locationId?: string | null;
} = {}): Promise<ExtractedCustomerRow[]> {
  const { data, error } = await supabase.rpc('list_extracted_customers', {
    p_from: opts.fromIso ?? null,
    p_to: opts.toIso ?? null,
    p_location_id: opts.locationId ?? null,
  });
  if (error) {
    // Graceful fallback only if migration is not yet applied on target DB.
    if (/could not find the function|list_extracted_customers|does not exist/i.test(error.message)) {
      const dj = await listAllDailyJournal({
        fromIso: opts.fromIso ?? null,
        toIso: opts.toIso ?? null,
        locationId: opts.locationId ?? null,
      });
      return extractCustomersFromJournalRows(dj);
    }
    throw new Error(error.message);
  }
  return ((data ?? []) as ExtractedCustomerRow[]).map((r) => ({
    ...r,
    overcam_jobs_count: Number(r.overcam_jobs_count ?? 0),
    muat_count: Number(r.muat_count ?? 0),
    bongkar_count: Number(r.bongkar_count ?? 0),
    oversee_moves_count: Number(r.oversee_moves_count ?? 0),
    in_moves_count: Number(r.in_moves_count ?? 0),
    out_moves_count: Number(r.out_moves_count ?? 0),
    adjust_moves_count: Number(r.adjust_moves_count ?? 0),
    total_in_qty: Number(r.total_in_qty ?? 0),
    total_out_qty: Number(r.total_out_qty ?? 0),
    shortage_count: Number(r.shortage_count ?? 0),
    containers: Array.isArray(r.containers) ? r.containers : [],
    truck_plates: Array.isArray(r.truck_plates) ? r.truck_plates : [],
    locations: Array.isArray(r.locations) ? r.locations : [],
    doc_refs: Array.isArray(r.doc_refs) ? r.doc_refs : [],
  }));
}

// Desktop Web Editor Bulk Operations ---------------------------------------------

export async function canUseWebEditor(): Promise<boolean> {
  const { data, error } = await supabase.rpc('can_use_web_editor');
  if (error) return false;
  return Boolean(data);
}

export async function bulkUpdateProducts(
  updates: BulkProductUpdateInput[],
): Promise<BulkUpdateProductsResult> {
  const { data, error } = await supabase.rpc('bulk_update_products', {
    p_updates: updates,
  });
  if (error) throw new Error(error.message);
  return data as BulkUpdateProductsResult;
}

export async function bulkUpsertRecognition(
  payload: BulkUpsertRecognitionPayload,
): Promise<BulkUpsertRecognitionResult> {
  const { data, error } = await supabase.rpc('bulk_upsert_recognition', {
    p_payload: payload,
  });
  if (error) throw new Error(error.message);
  return data as BulkUpsertRecognitionResult;
}

