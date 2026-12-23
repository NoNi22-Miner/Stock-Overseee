export type LocationKind = 'warehouse' | 'store' | 'other';

export type Location = {
  id: string;
  code: string;
  name: string;
  kind: LocationKind;
  is_active: boolean;
  aliases?: string[];
};

export type Product = {
  id: string;
  barcode: string;
  name: string;
  unit: string;
  min_stock: number;
  weight_kg?: number | null;
  is_active: boolean;
  category_id: string | null;
  /** Built from parts (Recognition Table); the name is then made by the database. */
  structured: boolean;
  grade_id: string | null;
  brand_id: string | null;
  label_ids: string[];
  mark_ids: string[];
  size: string[];
  /** Remark kept when this version's grade is not the team's standard grade. */
  grade_note?: string | null;
};

/** One box of a category's size pattern, e.g. { name: 'Panjang', unit: 'm', default: '6m' }. */
export type SizeBox = { name: string; unit?: string; optional?: boolean; default?: string };

export type Category = {
  id: string;
  name: string;
  aliases: string[];
  size_pattern: SizeBox[];
  default_unit: string;
  /** Grade to use when an item name matches this category and does not name a grade itself. */
  target_grade_id: string | null;
};

export type TermKind = 'grade' | 'label' | 'brand' | 'mark';

/** A grade, label, brand or mark in the Recognition Table. */
export type Term = {
  id: string;
  kind: TermKind;
  name: string;
  aliases: string[];
  meaning: string | null;
  /** Grade to use when an item name matches this entry and does not name a grade itself. */
  target_grade_id: string | null;
};

export type StockRow = {
  product_id: string;
  barcode: string;
  product_name: string;
  unit: string;
  min_stock: number;
  weight_kg?: number | null;
  effective_weight_kg?: number;
  location_id: string;
  location_code: string;
  location_name: string;
  qty: number;
  is_low: boolean;
};

export const DEFAULT_DOC_TYPES = ['DO', 'TGO', 'OTC'] as const;

export type MovementKind = 'IN' | 'OUT' | 'TRANSFER' | 'ADJUST';

export type MovementRow = {
  id: number;
  kind: MovementKind;
  qty: number;
  note: string | null;
  created_at: string;
  created_by: string | null;
  product_id: string;
  product_name: string;
  barcode: string;
  unit: string;
  from_location_id: string | null;
  from_code: string | null;
  to_location_id: string | null;
  to_code: string | null;
  qty_before: number | null;
  qty_after: number | null;
  actor_name: string | null;
  transfer_id: string | null;
  detail: 'receive' | 'return' | 'late' | null;
  scanned_at: string | null;
  doc_type?: string | null;
  doc_number?: string | null;
  doc_at?: string | null;
  journal_code?: string | null;
  container_number?: string | null;
  customer_name?: string | null;
};

export type TransferStatus = 'in_transit' | 'short' | 'done';

export type Transfer = {
  id: string;
  product_id: string;
  product_name: string;
  unit: string;
  barcode: string;
  from_location_id: string;
  to_location_id: string;
  from_code: string;
  to_code: string;
  qty_sent: number;
  qty_received: number | null;
  qty_returned: number;
  qty_late: number;
  qty_lost: number;
  qty_open: number;
  status: TransferStatus;
  note: string | null;
  receive_note: string | null;
  sent_by: string | null;
  sent_by_name: string | null;
  sent_at: string;
  received_by_name: string | null;
  received_at: string | null;
  resolved_by_name: string | null;
  resolved_at: string | null;
};

export type NotificationKind =
  | 'transfer_incoming'
  | 'transfer_received'
  | 'transfer_short'
  | 'transfer_resolved'
  | 'stock_change'
  | 'low_stock';

export type AppNotification = {
  id: number;
  kind: NotificationKind;
  title: string;
  body: string;
  data: { transfer_id?: string; product_id?: string; location_id?: string; movement_id?: number; shortage_id?: string };
  created_at: string;
  read_at: string | null;
};

export type ShortageStatus = 'open' | 'resolved' | 'dismissed';

export type StockShortageRow = {
  id: string;
  team_id: string;
  location_id: string;
  to_location_id: string | null;
  product_id: string;
  grade_id: string | null;
  client_id: string;
  job_ref: string;
  journal_code?: string | null;
  kind: 'OUT' | 'TRANSFER';
  customer_name: string;
  container_number?: string | null;
  truck_plate: string | null;
  requested_qty: number;
  deducted_qty: number;
  missing_qty: number;
  status: ShortageStatus;
  movement_id: number | null;
  transfer_id: string | null;
  reported_by: string | null;
  actor_name: string | null;
  scanned_at: string;
  note: string | null;
  resolved_by: string | null;
  resolved_by_name: string | null;
  resolved_at: string | null;
  resolution_note: string | null;
  created_at: string;
  product_name: string;
  barcode: string;
  unit: string;
  grade_name: string | null;
  location_code: string;
  location_name: string;
  to_location_code: string | null;
};

export type AppKind = 'stock_oversee' | 'overcam';

export type TeamMember = {
  id: string;
  user_code: string | null;
  display_name: string;
  role: import('./roles').Role;
  is_active: boolean;
  can_transfer: boolean;
  can_web_editor?: boolean;
  last_seen_at: string | null;
  online: boolean;
  created_at: string;
  username: string | null;
  all_locations: boolean;
  location_ids: string[];
};

export type RecognitionMatchMode = 'size_label' | 'balanced' | 'full';

export type RecognitionConfig = {
  /**
   * - size_label: Search Size + Labels / Brand / Mark fast; show matching Types to choose when close.
   * - balanced: Weigh Category when given, otherwise match Size + Labels / Brand / Mark.
   * - full: Strict full-part comparison (Category + Grade + Labels + Size + Brand + Marks).
   */
  match_mode: RecognitionMatchMode;
  /** Lighter camera capture & resized crop before OCR for faster scanning. */
  fast_ocr: boolean;
  /** Automatically select only when 1 unique item wins clearly; show picker when multiple types match. */
  auto_pick_single: boolean;
  /** Extra paperwork noise words ignored during scanning (e.g. PCS, QTY). */
  ignore_words: string[];
};

export type Team = {
  id: string;
  name: string;
  default_grade_id: string | null;
  recognition_config?: Partial<RecognitionConfig> | null;
  doc_types?: string[] | null;
};

export type DriveMediaCategory =
  | 'overcam_muat'
  | 'overcam_bongkar'
  | 'input'
  | 'output'
  | 'transfer'
  | 'adjust'
  | 'journal';

export type DriveMediaPhase = 'begin' | 'item' | 'finish' | 'doc' | 'note';

export type DailyJournalPhoto = {
  photo_code: string | null;
  phase: DriveMediaPhase;
  filename: string;
  drive_web_view_link: string | null;
  drive_folder_url: string | null;
  upload_status: 'pending' | 'uploaded' | 'failed';
};

export type DailyJournalRow = {
  row_uid: string;
  row_source: 'movement' | 'overcam_job' | 'drive_media';
  team_id: string;
  location_id: string | null;
  location_code: string;
  to_location_id: string | null;
  to_location_code: string | null;
  journal_code: string | null;
  photo_code: string | null;
  category: DriveMediaCategory;
  direction: 'IN' | 'OUT' | 'TRANSFER' | 'ADJUST' | 'JOURNAL';
  status: 'pending' | 'finished';
  started_at: string | null;
  finished_at: string | null;
  journal_at: string;
  customer_name: string | null;
  container_number: string | null;
  truck_plate: string | null;
  product_id: string | null;
  item_name: string;
  barcode: string | null;
  grade_name: string | null;
  qty: number;
  unit: string;
  doc_type: string | null;
  doc_number: string | null;
  job_ref: string | null;
  actor_name: string | null;
  drive_web_view_link: string | null;
  drive_folder_url: string | null;
  drive_photos: DailyJournalPhoto[];
  note: string | null;
  movement_id: number | null;
  overcam_job_id: string | null;
};

export type DailyMovementTrend = {
  day: string;
  in_qty: number;
  out_qty: number;
  transfer_qty: number;
  adjust_qty: number;
  in_moves: number;
  out_moves: number;
  transfer_moves: number;
  adjust_moves: number;
  total_moves: number;
};

export type DeleteProductResult = {
  ok: boolean;
  id: string;
  name: string;
  deleted: boolean;
  deactivated: boolean;
  reason?: string;
};

export type BatchDeleteProductsResult = {
  deleted_count: number;
  deactivated_count: number;
  deleted_ids: string[];
  deactivated_ids: string[];
};

export type ExtractedCustomerRow = {
  customer_key: string;
  customer_name: string;
  in_overcam: boolean;
  in_stock_oversee: boolean;
  overcam_jobs_count: number;
  muat_count: number;
  bongkar_count: number;
  oversee_moves_count: number;
  in_moves_count: number;
  out_moves_count: number;
  adjust_moves_count: number;
  total_in_qty: number;
  total_out_qty: number;
  shortage_count: number;
  containers: string[];
  truck_plates: string[];
  locations: string[];
  doc_refs: string[];
  first_seen_at: string;
  last_seen_at: string;
};

export type LabelBulkOp = 'replace' | 'add' | 'remove';

export type BulkProductUpdateInput = {
  id: string;
  barcode?: string;
  unit?: string;
  min_stock?: number;
  is_active?: boolean;
  weight_kg?: number | null;
  clear_weight?: boolean;
  apply_weight_to_family?: boolean;
  category_id?: string | null;
  grade_id?: string | null;
  clear_grade?: boolean;
  brand_id?: string | null;
  clear_brand?: boolean;
  label_ids?: string[];
  label_op?: LabelBulkOp;
  mark_ids?: string[];
  size?: string[];
  grade_note?: string | null;
};

export type BulkUpdateProductsResult = {
  updated_count: number;
  family_propagated_count: number;
  updated_ids: string[];
};

export type BulkCategoryInput = {
  id?: string | null;
  name: string;
  aliases: string[];
  size_pattern: SizeBox[];
  default_unit: string;
  target_grade_id: string | null;
};

export type BulkTermInput = {
  id?: string | null;
  kind: TermKind;
  name: string;
  aliases: string[];
  meaning: string | null;
  target_grade_id: string | null;
};

export type BulkAliasInput = {
  original_spelling?: string | null;
  spelling: string;
  product_id: string;
};

export type BulkUpsertRecognitionPayload = {
  categories?: BulkCategoryInput[];
  delete_category_ids?: string[];
  terms?: BulkTermInput[];
  delete_term_ids?: string[];
  aliases?: BulkAliasInput[];
  delete_spellings?: string[];
  config?: RecognitionConfig;
  doc_types?: string[];
};

export type BulkUpsertRecognitionResult = {
  categories_saved: number;
  categories_deleted: number;
  terms_saved: number;
  terms_deleted: number;
  aliases_saved: number;
  aliases_deleted: number;
};
