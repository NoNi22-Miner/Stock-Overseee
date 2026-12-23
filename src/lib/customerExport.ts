// Pure Customer List aggregation, filtering & Excel/CSV builder across OverCam + Stock Overseee.
import type { DailyJournalRow, ExtractedCustomerRow } from './types';

export const CUSTOMER_EXPORT_HEADERS: string[] = [
  'Customer Name',
  'Sources',
  'OverCam Jobs',
  'Muat (Load)',
  'Bongkar (Unload)',
  'Stock Overseee Moves',
  'IN Moves',
  'OUT Moves',
  'Adjust Moves',
  'Total IN Qty',
  'Total OUT / Transfer Qty',
  'Consolidation Shortages',
  'Containers',
  'Truck Plates',
  'Locations',
  'Sample Doc / DJ Refs',
  'First Seen',
  'Last Seen',
];

function fmtNum(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return '0';
  return Number.isInteger(v) ? String(v) : v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

function fmtTs(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatCustomerSources(r: Pick<ExtractedCustomerRow, 'in_overcam' | 'in_stock_oversee'>): string {
  const parts: string[] = [];
  if (r.in_overcam) parts.push('OverCam');
  if (r.in_stock_oversee) parts.push('Stock Oversee');
  return parts.join(' + ') || 'Unknown';
}

export function buildCustomerDirectoryTable(rows: ExtractedCustomerRow[]): string[][] {
  return [
    CUSTOMER_EXPORT_HEADERS,
    ...rows.map((r) => [
      r.customer_name,
      formatCustomerSources(r),
      String(r.overcam_jobs_count ?? 0),
      String(r.muat_count ?? 0),
      String(r.bongkar_count ?? 0),
      String(r.oversee_moves_count ?? 0),
      String(r.in_moves_count ?? 0),
      String(r.out_moves_count ?? 0),
      String(r.adjust_moves_count ?? 0),
      fmtNum(r.total_in_qty),
      fmtNum(r.total_out_qty),
      String(r.shortage_count ?? 0),
      (r.containers ?? []).join(', '),
      (r.truck_plates ?? []).join(', '),
      (r.locations ?? []).join(', '),
      (r.doc_refs ?? []).join(', '),
      fmtTs(r.first_seen_at),
      fmtTs(r.last_seen_at),
    ]),
  ];
}

export function buildCustomerCsv(rows: ExtractedCustomerRow[]): string {
  const esc = (cell: string) => {
    const safe = /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return buildCustomerDirectoryTable(rows)
    .map((row) => row.map((c) => esc(String(c ?? ''))).join(','))
    .join('\r\n');
}

/**
 * Fallback client-side customer extraction from Daily Journal rows if the DB RPC is unavailable.
 */
export function extractCustomersFromJournalRows(rows: DailyJournalRow[]): ExtractedCustomerRow[] {
  const map = new Map<
    string,
    {
      name: string;
      latestTs: number;
      earliestIso: string;
      latestIso: string;
      inOvercam: boolean;
      inOversee: boolean;
      overcamJobs: Set<string>;
      muatJobs: Set<string>;
      bongkarJobs: Set<string>;
      overseeMoves: number;
      inMoves: number;
      outMoves: number;
      adjMoves: number;
      inQty: number;
      outQty: number;
      containers: Set<string>;
      plates: Set<string>;
      locations: Set<string>;
      refs: Set<string>;
    }
  >();

  for (const r of rows) {
    const rawName = (r.customer_name ?? '').trim().replace(/\s+/g, ' ');
    if (!rawName) continue;
    const key = rawName.toUpperCase();
    const iso = r.journal_at || r.started_at || new Date().toISOString();
    const ts = new Date(iso).getTime() || 0;

    let entry = map.get(key);
    if (!entry) {
      entry = {
        name: rawName,
        latestTs: ts,
        earliestIso: iso,
        latestIso: iso,
        inOvercam: false,
        inOversee: false,
        overcamJobs: new Set(),
        muatJobs: new Set(),
        bongkarJobs: new Set(),
        overseeMoves: 0,
        inMoves: 0,
        outMoves: 0,
        adjMoves: 0,
        inQty: 0,
        outQty: 0,
        containers: new Set(),
        plates: new Set(),
        locations: new Set(),
        refs: new Set(),
      };
      map.set(key, entry);
    }

    if (ts >= entry.latestTs) {
      entry.latestTs = ts;
      entry.latestIso = iso;
      entry.name = rawName;
    }
    if (iso < entry.earliestIso) entry.earliestIso = iso;

    const isOvc = r.category === 'overcam_muat' || r.category === 'overcam_bongkar' || r.doc_type === 'OVC';
    if (isOvc) {
      entry.inOvercam = true;
      const jKey = r.overcam_job_id || r.journal_code || r.job_ref || r.row_uid;
      entry.overcamJobs.add(jKey);
      if (r.category === 'overcam_muat' || r.direction === 'OUT') entry.muatJobs.add(jKey);
      if (r.category === 'overcam_bongkar' || r.direction === 'IN') entry.bongkarJobs.add(jKey);
    } else if (r.row_source === 'movement') {
      entry.inOversee = true;
      entry.overseeMoves += 1;
    } else {
      entry.inOversee = true;
    }

    if (r.direction === 'IN') {
      entry.inMoves += 1;
      entry.inQty += Number(r.qty || 0);
    } else if (r.direction === 'OUT' || r.direction === 'TRANSFER') {
      entry.outMoves += 1;
      entry.outQty += Number(r.qty || 0);
    } else if (r.direction === 'ADJUST') {
      entry.adjMoves += 1;
    }

    if (r.container_number?.trim()) entry.containers.add(r.container_number.trim().toUpperCase());
    if (r.truck_plate?.trim()) entry.plates.add(r.truck_plate.trim().toUpperCase());
    if (r.location_code?.trim()) entry.locations.add(r.location_code.trim());
    if (r.to_location_code?.trim()) entry.locations.add(r.to_location_code.trim());
    const ref = r.journal_code || [r.doc_type, r.doc_number].filter(Boolean).join(' ') || r.job_ref;
    if (ref?.trim()) entry.refs.add(ref.trim());
  }

  return [...map.entries()]
    .map(([customer_key, e]) => ({
      customer_key,
      customer_name: e.name,
      in_overcam: e.inOvercam,
      in_stock_oversee: e.inOversee,
      overcam_jobs_count: e.overcamJobs.size,
      muat_count: e.muatJobs.size,
      bongkar_count: e.bongkarJobs.size,
      oversee_moves_count: e.overseeMoves,
      in_moves_count: e.inMoves,
      out_moves_count: e.outMoves,
      adjust_moves_count: e.adjMoves,
      total_in_qty: e.inQty,
      total_out_qty: e.outQty,
      shortage_count: 0,
      containers: [...e.containers].sort(),
      truck_plates: [...e.plates].sort(),
      locations: [...e.locations].sort(),
      doc_refs: [...e.refs].sort().slice(0, 25),
      first_seen_at: e.earliestIso,
      last_seen_at: e.latestIso,
    }))
    .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at) || a.customer_key.localeCompare(b.customer_key));
}
