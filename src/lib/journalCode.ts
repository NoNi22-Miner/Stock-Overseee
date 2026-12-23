// Shared Staff-ID daily journal & searchable photo code contract.
// Keep 100% pure (zero React Native imports) so both mobile/web bundles and Node unit tests import it directly.

export type JournalDirection = 'IN' | 'OUT' | 'TRANSFER' | 'ADJUST' | 'JOURNAL';

/** Strips spaces, hyphens, underscores, and symbols; uppercases to an unbroken alphanumeric tag. */
export function sanitizeAlnumUpper(raw: string | null | undefined, maxLen = 40): string {
  return (raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, maxLen);
}

/**
 * Staff Tag (<StaffID>):
 *   1. UserID (`user_code`, e.g. "STF-02" -> "STF02")
 *   2. Short sanitized slug from `username` or `display_name`
 *   3. Fallback "OWN"
 */
export function deriveStaffTag(opts: {
  userCode?: string | null;
  username?: string | null;
  displayName?: string | null;
}): string {
  const fromCode = sanitizeAlnumUpper(opts.userCode, 12);
  if (fromCode) return fromCode;
  const fromUser = sanitizeAlnumUpper(opts.username, 8);
  if (fromUser.length >= 2) return fromUser;
  const fromName = sanitizeAlnumUpper(opts.displayName, 6);
  if (fromName.length >= 2) return fromName;
  return 'OWN';
}

/** Local 6-digit YYMMDD date stamp (e.g. "261219"). */
export function formatYYMMDDLocal(dateInput: Date | string = new Date()): string {
  const d = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  const yy = String(safe.getFullYear() % 100).padStart(2, '0');
  const mm = String(safe.getMonth() + 1).padStart(2, '0');
  const dd = String(safe.getDate()).padStart(2, '0');
  return `${yy}${mm}${dd}`;
}

/** Local calendar date formatted as YYYY-MM-DD. */
export function formatYYYYMMDDLocal(dateInput: Date | string = new Date()): string {
  const d = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  const yyyy = safe.getFullYear();
  const mm = String(safe.getMonth() + 1).padStart(2, '0');
  const dd = String(safe.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/** Deterministic 2-char uppercase alphanumeric hash from a Web device key. */
export function webHash2(deviceKey: string | null | undefined): string {
  const seed = (deviceKey ?? '').trim() || 'web-default';
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const idx = (h >>> 0) % (36 * 36);
  return idx.toString(36).toUpperCase().padStart(2, '0');
}

export function webTokenPrefix(isWeb: boolean, deviceKey?: string | null): string {
  if (!isWeb) return '';
  return `W${webHash2(deviceKey)}`;
}

export function formatSeqDigits(seq: number): string {
  const n = Math.max(1, Math.floor(Number.isFinite(seq) ? seq : 1));
  return n < 100 ? String(n).padStart(2, '0') : String(n);
}

/** Prefix before daily sequence digits, e.g. "DJ261219STF02" or "DJ261219STF02W7A". */
export function buildJournalPrefix(opts: {
  date?: Date | string;
  staffTag: string;
  isWeb: boolean;
  deviceKey?: string | null;
}): string {
  const cleanStaff = sanitizeAlnumUpper(opts.staffTag, 12) || 'OWN';
  return `DJ${formatYYMMDDLocal(opts.date)}${cleanStaff}${webTokenPrefix(opts.isWeb, opts.deviceKey)}`;
}

/** Unbroken single-token daily job code, e.g. "DJ261219STF0201" or "DJ261219STF02W7A01". */
export function formatJournalCode(opts: {
  date?: Date | string;
  staffTag: string;
  isWeb: boolean;
  deviceKey?: string | null;
  seq: number;
  retrySuffix?: string | null;
}): string {
  const prefix = buildJournalPrefix(opts);
  const seqStr = formatSeqDigits(opts.seq);
  const retry = sanitizeAlnumUpper(opts.retrySuffix, 6);
  return `${prefix}${seqStr}${retry}`;
}

/** Unbroken single-token photo code, e.g. "DJ261219STF0201P02". */
export function formatPhotoCode(journalCode: string, phaseIndex1Based: number): string {
  const cleanJournal = sanitizeAlnumUpper(journalCode, 40) || 'DJ';
  const idx = Math.max(1, Math.floor(Number.isFinite(phaseIndex1Based) ? phaseIndex1Based : 1));
  const nn = idx < 100 ? String(idx).padStart(2, '0') : String(idx);
  return `${cleanJournal}P${nn}`;
}

/** Appends unbroken REV<n> token to a Job Code or Photo Code (e.g. "DJ261219STF0201P02REV1"). */
export function formatRevisionCode(baseCode: string, revNo: number): string {
  const n = Math.max(1, Math.floor(Number.isFinite(revNo) ? revNo : 1));
  const stripped = sanitizeAlnumUpper(baseCode, 44).replace(/REV\d+$/, '') || 'DJ';
  return `${stripped}REV${n}`;
}

/** Appends notarized [REV<n>] tag to an item or customer display name without stacking old REV tags. */
export function formatRevisedName(name: string, revNo: number): string {
  const n = Math.max(1, Math.floor(Number.isFinite(revNo) ? revNo : 1));
  const stripped = (name ?? '').trim().replace(/\s*\[REV\d+\]$/i, '').trim() || 'Item';
  return `${stripped} [REV${n}]`;
}

export function parseRevNumberFromCode(code: string | null | undefined): number {
  const clean = sanitizeAlnumUpper(code, 64);
  const m = clean.match(/REV(\d+)$/);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Extracts daily numeric sequence for an exact device/day prefix, stripping optional R<n> or REV<n> suffix. */
export function parseJournalSeq(journalCode: string | null | undefined, expectedPrefix: string): number {
  const code = sanitizeAlnumUpper(journalCode, 48);
  const prefix = sanitizeAlnumUpper(expectedPrefix, 40);
  if (!code || !prefix || !code.startsWith(prefix)) return 0;
  const tail = code
    .slice(prefix.length)
    .replace(/REV\d+$/, '')
    .replace(/P\d+$/, '')
    .replace(/R\d+$/, '');
  if (!/^\d+$/.test(tail)) return 0;
  const n = Number(tail);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Deterministic collision fallback suffix (R2, R3, ...) when offline code already exists on server. */
export function withCollisionRetrySuffix(journalCode: string, attempt: number): string {
  const base = sanitizeAlnumUpper(journalCode, 40).replace(/R\d+$/, '');
  const n = Math.max(2, Math.floor(attempt));
  return `${base}R${n}`;
}

function compactFilenameSegment(raw: string | null | undefined, fallback: string, maxLen = 28): string {
  const words = (raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return fallback;
  const joined = words.map((w) => (w.length > 1 ? w[0].toUpperCase() + w.slice(1) : w.toUpperCase())).join('');
  return joined.slice(0, maxLen) || fallback;
}

/**
 * Formats Drive filename as:
 *   <NN>-<PhotoCode[REVn]>-<IN|OUT|TRANSFER|ADJUST|JOURNAL>-<CustOrContainer>-<ShortItem[REVn]>-<QtyUnit>.jpg
 */
export function formatDrivePhotoFilename(opts: {
  index: number;
  photoCode: string;
  direction: JournalDirection;
  customerOrContainer?: string | null;
  itemOrPhase?: string | null;
  qty?: number | null;
  unit?: string | null;
  revNo?: number | null;
}): string {
  const nn = String(Math.max(1, Math.floor(opts.index))).padStart(2, '0');
  const rev = opts.revNo && opts.revNo > 0 ? Math.floor(opts.revNo) : 0;
  const baseCode = sanitizeAlnumUpper(opts.photoCode, 48) || `DJPHOTO${nn}`;
  const code = rev > 0 && !/REV\d+$/.test(baseCode) ? formatRevisionCode(baseCode, rev) : baseCode;
  const dir = opts.direction === 'IN' || opts.direction === 'OUT' ? opts.direction : opts.direction === 'TRANSFER' ? 'OUT' : opts.direction;
  const cust = compactFilenameSegment(opts.customerOrContainer, 'General', 24);
  const rawItem = compactFilenameSegment(opts.itemOrPhase, 'Photo', rev > 0 ? 22 : 28);
  const item = rev > 0 && !new RegExp(`REV${rev}$`, 'i').test(rawItem) ? `${rawItem}REV${rev}` : rawItem;
  const qtyNum = opts.qty != null && Number.isFinite(Number(opts.qty)) && Number(opts.qty) > 0
    ? (Number.isInteger(Number(opts.qty))
        ? String(Number(opts.qty))
        : Number(opts.qty).toFixed(3).replace(/0+$/, '').replace(/\.$/, ''))
    : '';
  const unitClean = compactFilenameSegment(opts.unit, '', 10);
  const qtyUnit = qtyNum ? `${qtyNum}${unitClean}` : '0';
  return `${nn}-${code}-${dir}-${cust}-${item}-${qtyUnit}.jpg`;
}

export function buildDriveSearchDescription(opts: {
  photoCode: string;
  journalCode: string;
  customerName?: string | null;
  containerNumber?: string | null;
  truckPlate?: string | null;
  itemName?: string | null;
  qty?: number | null;
  unit?: string | null;
  docType?: string | null;
  docNumber?: string | null;
  note?: string | null;
  revNo?: number | null;
  revReason?: string | null;
  revisedBy?: string | null;
}): string {
  const qtyText =
    opts.qty != null && Number(opts.qty) > 0
      ? `${opts.qty}${opts.unit ? ` ${opts.unit}` : ''}`
      : '';
  const rev = opts.revNo && opts.revNo > 0 ? Math.floor(opts.revNo) : 0;
  return [
    `PhotoCode: ${sanitizeAlnumUpper(opts.photoCode, 48)}`,
    `JournalCode: ${sanitizeAlnumUpper(opts.journalCode, 48)}`,
    rev > 0 ? `Revision: REV${rev}` : '',
    opts.customerName?.trim() ? `Customer: ${opts.customerName.trim()}` : '',
    opts.containerNumber?.trim() ? `Container: ${opts.containerNumber.trim()}` : '',
    opts.truckPlate?.trim() ? `Plate: ${opts.truckPlate.trim()}` : '',
    opts.itemName?.trim() ? `Item: ${opts.itemName.trim()}${qtyText ? ` (${qtyText})` : ''}` : '',
    opts.docType?.trim() || opts.docNumber?.trim()
      ? `Doc: ${[opts.docType?.trim(), opts.docNumber?.trim()].filter(Boolean).join(' ')}`
      : '',
    opts.revReason?.trim() ? `RevReason: ${opts.revReason.trim()}` : '',
    opts.revisedBy?.trim() ? `RevisedBy: ${opts.revisedBy.trim()}` : '',
    opts.note?.trim() ? `Note: ${opts.note.trim()}` : '',
  ]
    .filter(Boolean)
    .join(' | ');
}
