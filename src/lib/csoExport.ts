import { buildDailyJournalTable } from './journalExport';
import type {
  DailyJournalRow,
  Location,
  MovementRow,
  Product,
  StockRow,
  StockShortageRow,
  Transfer,
} from './types';
import { writeMultiSheetXlsx } from './xlsx';

export type CsoExtractInput = {
  teamName: string;
  exportedAt?: Date;
  fromDate?: string;
  toDate?: string;
  locationCode?: string | null;
  locations: Location[];
  products: Product[];
  stock: StockRow[];
  movements: MovementRow[];
  shortages: StockShortageRow[];
  transfers: Transfer[];
  journalRows?: DailyJournalRow[];
};

const fmtNum = (n: number | null | undefined) => {
  if (n == null || Number.isNaN(Number(n))) return '';
  const v = Number(n);
  return Number.isInteger(v) ? String(v) : v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
};

const fmtTs = (iso: string | null | undefined) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

export function buildCsoSheets(input: CsoExtractInput): { name: string; rows: string[][] }[] {
  const locById = new Map(input.locations.map((l) => [l.id, l]));
  const openShortages = input.shortages.filter((s) => s.status === 'open');
  const totalMissing = openShortages.reduce((sum, s) => sum + Number(s.missing_qty || 0), 0);
  const openTransfers = input.transfers.filter((t) => t.status === 'in_transit' || t.status === 'short');

  // Count movements by Action & Doc Type for the executive summary sheet
  const byKind = new Map<string, number>();
  const byDoc = new Map<string, number>();
  for (const m of input.movements) {
    byKind.set(m.kind, (byKind.get(m.kind) ?? 0) + 1);
    const dt = (m.doc_type ?? '').trim() || '(Unassigned)';
    byDoc.set(dt, (byDoc.get(dt) ?? 0) + 1);
  }

  const summaryRows: string[][] = [
    ['Metric', 'Value', 'Notes'],
    ['Team', input.teamName || 'My Team', ''],
    ['Extracted At', fmtTs((input.exportedAt ?? new Date()).toISOString()), 'Local device time'],
    [
      'Period',
      `${input.fromDate?.trim() || 'Start'} -> ${input.toDate?.trim() || 'Today'}`,
      'Applied to Movements, Consolidation & Transfers',
    ],
    ['Location Filter', input.locationCode || 'All Locations', ''],
    ['Active Catalog Items', String(input.products.filter((p) => p.is_active).length), `${input.products.length} total items`],
    ['Stock On Hand Rows', String(input.stock.length), `${input.stock.filter((s) => s.is_low).length} low stock alerts`],
    ['Movements Extracted', String(input.movements.length), `IN ${byKind.get('IN') ?? 0} · OUT ${byKind.get('OUT') ?? 0} · TRANSFER ${byKind.get('TRANSFER') ?? 0} · ADJUST ${byKind.get('ADJUST') ?? 0}`],
    ['Open Consolidation Missing', String(openShortages.length), `Total Missing Qty: ${fmtNum(totalMissing)}`],
    ['Open Transfers', String(openTransfers.length), `${input.transfers.length} transfers in period`],
    ['', '', ''],
    ['Document Type Breakdown', 'Movement Count', 'DO / TGO / OTC / OVC'],
    ...[...byDoc.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([dt, count]) => [dt, String(count), '']),
  ];

  const stockRows: string[][] = [
    ['Location Code', 'Location Name', 'Item Code', 'Item Name', 'Unit', 'Qty On Hand', 'Min Stock', 'Status', 'Alert'],
    ...[...input.stock]
      .sort((a, b) => a.location_code.localeCompare(b.location_code) || a.product_name.localeCompare(b.product_name))
      .map((s) => [
        s.location_code,
        locById.get(s.location_id)?.name ?? s.location_name,
        s.barcode,
        s.product_name,
        s.unit,
        fmtNum(s.qty),
        fmtNum(s.min_stock),
        Number(s.qty) <= 0 ? 'ZERO' : s.is_low ? 'LOW' : 'OK',
        s.is_low ? 'Below min' : '',
      ]),
  ];

  const movementRows: string[][] = [
    [
      'Doc DateTime',
      'Doc Type',
      'Doc Number',
      'Action',
      'Detail',
      'Item Code',
      'Item Name',
      'Qty',
      'Unit',
      'Qty Before',
      'Qty After',
      'From Loc',
      'To Loc',
      'Staff',
      'Note',
      'Recorded At',
    ],
    ...input.movements.map((m) => [
      fmtTs(m.doc_at ?? m.scanned_at ?? m.created_at),
      m.doc_type ?? '',
      m.doc_number ?? '',
      m.kind,
      m.detail ?? '',
      m.barcode,
      m.product_name,
      fmtNum(m.qty),
      m.unit,
      fmtNum(m.qty_before),
      fmtNum(m.qty_after),
      m.from_code ?? '',
      m.to_code ?? '',
      m.actor_name ?? '',
      m.note ?? '',
      fmtTs(m.created_at),
    ]),
  ];

  const shortageRows: string[][] = [
    [
      'Status',
      'Detected At',
      'Location',
      'Item Code',
      'Item Name',
      'Action',
      'Requested Qty',
      'Deducted Qty',
      'Missing Qty',
      'Unit',
      'Staff',
      'Resolution',
      'Resolved By',
      'Resolved At',
      'Note',
    ],
    ...input.shortages.map((s) => [
      s.status.toUpperCase(),
      fmtTs(s.created_at),
      s.location_code,
      s.barcode,
      s.product_name,
      s.kind,
      fmtNum(s.requested_qty),
      fmtNum(s.deducted_qty),
      fmtNum(s.missing_qty),
      s.unit,
      s.actor_name ?? '',
      s.resolution_note ?? '',
      s.resolved_by_name ?? '',
      fmtTs(s.resolved_at),
      s.note ?? '',
    ]),
  ];

  const transferRows: string[][] = [
    [
      'Sent At',
      'From',
      'To',
      'Item Code',
      'Item Name',
      'Status',
      'Qty Sent',
      'Qty Received',
      'Qty Returned',
      'Qty Late',
      'Qty Lost',
      'Qty Open',
      'Unit',
      'Sent By',
      'Note',
    ],
    ...input.transfers.map((t) => [
      fmtTs(t.sent_at),
      t.from_code,
      t.to_code,
      t.barcode,
      t.product_name,
      t.status,
      fmtNum(t.qty_sent),
      fmtNum(t.qty_received),
      fmtNum(t.qty_returned),
      fmtNum(t.qty_late),
      fmtNum(t.qty_lost),
      fmtNum(t.qty_open),
      t.unit,
      t.sent_by_name ?? '',
      t.note ?? '',
    ]),
  ];

  // Opname-compatible sheet: upload straight back to Import -> Stock Opname / Adjust (never duplicates items)
  const stockByLocAndProd = new Map<string, StockRow>();
  for (const s of input.stock) stockByLocAndProd.set(`${s.location_id}|${s.product_id}`, s);
  const opnameLocs = input.locationCode
    ? input.locations.filter((l) => l.code === input.locationCode)
    : input.locations.filter((l) => l.is_active);
  const targetLocs = opnameLocs.length > 0 ? opnameLocs : input.locations.slice(0, 1);

  const opnameRows: string[][] = [['Code', 'Name', 'Qty', 'Location', 'Note', 'Unit', 'Min Stock', 'Active']];
  const activeProducts = [...input.products]
    .filter((p) => p.is_active)
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const loc of targetLocs) {
    for (const p of activeProducts) {
      const s = stockByLocAndProd.get(`${loc.id}|${p.id}`);
      opnameRows.push([
        p.barcode,
        p.name,
        fmtNum(s?.qty ?? 0),
        loc.code,
        'Stock Opname',
        p.unit,
        fmtNum(p.min_stock),
        p.is_active ? 'YES' : 'NO',
      ]);
    }
  }

  const sheets: { name: string; rows: string[][] }[] = [
    { name: 'Summary', rows: summaryRows },
    { name: 'Stock On Hand', rows: stockRows },
    { name: 'Movements', rows: movementRows },
    { name: 'Consolidation', rows: shortageRows },
    { name: 'Transfers', rows: transferRows },
    { name: 'Catalog Opname', rows: opnameRows },
  ];
  if (input.journalRows && input.journalRows.length > 0) {
    sheets.push({ name: 'Daily Journal', rows: buildDailyJournalTable(input.journalRows) });
  }
  return sheets;
}

export function buildCsoWorkbook(input: CsoExtractInput): Uint8Array {
  return writeMultiSheetXlsx(buildCsoSheets(input));
}
