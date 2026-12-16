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
  kind: 'OUT' | 'TRANSFER';
  customer_name: string;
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


