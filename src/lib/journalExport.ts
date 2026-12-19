// Pure 19-column Daily Journal Excel (.xlsx) & CSV formatter (zero React Native imports).
import { formatYYYYMMDDLocal } from './journalCode';
import type { DailyJournalRow } from './types';

export const DAILY_JOURNAL_HEADERS: string[] = [
  'Journal Code',
  'Photo Code',
  'Date',
  'Time Start',
  'Time Finish',
  'Direction',
  'Status',
  'Customer / Container',
  'Truck Plate',
  'Item',
  'Grade',
  'Qty',
  'Unit',
  'Location',
  'Doc Type',
  'Doc No / Job Ref',
  'Staff',
  'Drive Photo Link',
  'Note',
];

function fmtClock(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtNum(n: number | null | undefined): string {
  if (n == null || Number.isNaN(Number(n))) return '';
  const v = Number(n);
  return Number.isInteger(v) ? String(v) : v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

export function formatCustomerContainer(customerName?: string | null, containerNumber?: string | null): string {
  const cust = (customerName ?? '').trim();
  const ctr = (containerNumber ?? '').trim();
  if (cust && ctr) return `${cust} [${ctr}]`;
  return cust || ctr;
}

export function buildDailyJournalDataRows(rows: DailyJournalRow[]): string[][] {
  return rows.map((r) => {
    const primaryIso = r.journal_at || r.started_at || '';
    const dateStr = primaryIso ? formatYYYYMMDDLocal(primaryIso) : '';
    const timeStart = fmtClock(r.started_at || r.journal_at);
    const timeFinish = r.status === 'pending' ? '' : fmtClock(r.finished_at);
    const loc =
      r.to_location_code && r.to_location_code !== r.location_code
        ? `${r.location_code || '?'} -> ${r.to_location_code}`
        : r.location_code || '';
    const docRefs: string[] = [];
    if (r.doc_number?.trim()) docRefs.push(r.doc_number.trim());
    if (r.job_ref?.trim() && r.job_ref.trim() !== r.doc_number?.trim()) docRefs.push(r.job_ref.trim());
    const driveLink =
      r.drive_web_view_link ||
      r.drive_photos?.find((p) => p.drive_web_view_link)?.drive_web_view_link ||
      r.drive_folder_url ||
      r.drive_photos?.find((p) => p.drive_folder_url)?.drive_folder_url ||
      '';
    const photoCode =
      r.photo_code ||
      r.drive_photos?.find((p) => p.photo_code)?.photo_code ||
      '';

    return [
      r.journal_code ?? '',
      photoCode,
      dateStr,
      timeStart,
      timeFinish,
      r.direction,
      r.status === 'pending' ? 'Pending' : 'Finished',
      formatCustomerContainer(r.customer_name, r.container_number),
      r.truck_plate ?? '',
      r.item_name ?? '',
      r.grade_name ?? '',
      fmtNum(r.qty),
      r.unit ?? '',
      loc,
      r.doc_type ?? '',
      docRefs.join(' / '),
      r.actor_name ?? '',
      driveLink,
      r.note ?? '',
    ];
  });
}

export function buildDailyJournalTable(rows: DailyJournalRow[]): string[][] {
  return [DAILY_JOURNAL_HEADERS, ...buildDailyJournalDataRows(rows)];
}

export function buildDailyJournalCsv(rows: DailyJournalRow[]): string {
  const esc = (cell: string) => {
    const safe = /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return buildDailyJournalTable(rows)
    .map((row) => row.map((c) => esc(String(c ?? ''))).join(','))
    .join('\r\n');
}
