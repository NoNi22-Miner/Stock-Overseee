const pad2 = (n: number) => String(n).padStart(2, '0');

/** Local calendar date formatted as YYYY-MM-DD. */
export function formatLocalDate(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Local clock time formatted as HH:mm (24h). */
export function formatLocalTime(d = new Date()): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Parses editable YYYY-MM-DD and HH:mm (or HH:mm:ss) inputs in the device's local timezone into an
 * ISO-8601 UTC timestamp string, or returns `null` when invalid.
 */
export function parseLocalDateTimeIso(dateStr: string, timeStr: string): string | null {
  const dClean = dateStr.trim().replace(/\//g, '-');
  const dm = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(dClean);
  if (!dm) return null;
  const y = Number(dm[1]);
  const m = Number(dm[2]);
  const day = Number(dm[3]);
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || day < 1 || day > 31) return null;

  const tClean = timeStr.trim().replace(/\./g, ':');
  const tm = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(tClean);
  if (!tm) return null;
  const hh = Number(tm[1]);
  const mm = Number(tm[2]);
  const ss = tm[3] ? Number(tm[3]) : 0;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;

  const dt = new Date(y, m - 1, day, hh, mm, ss, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== day) return null;
  return dt.toISOString();
}

/** Builds inclusive local start-of-day / end-of-day UTC ISO bounds for filter queries. */
export function localDateRangeToIso(fromDate?: string, toDate?: string): {
  fromIso: string | null;
  toIso: string | null;
  error: string | null;
} {
  let fromIso: string | null = null;
  let toIso: string | null = null;

  if (fromDate?.trim()) {
    const start = parseLocalDateTimeIso(fromDate.trim(), '00:00:00');
    if (!start) return { fromIso: null, toIso: null, error: 'From date must be YYYY-MM-DD' };
    fromIso = start;
  }
  if (toDate?.trim()) {
    const base = parseLocalDateTimeIso(toDate.trim(), '23:59:59');
    if (!base) return { fromIso: null, toIso: null, error: 'To date must be YYYY-MM-DD' };
    const end = new Date(base);
    end.setMilliseconds(999);
    toIso = end.toISOString();
  }
  if (fromIso && toIso && fromIso > toIso) {
    return { fromIso: null, toIso: null, error: 'From date cannot be after To date' };
  }
  return { fromIso, toIso, error: null };
}

/** Formats UTF-8 BOM RFC-4180 CSV bytes so Excel preserves text encoding and commas safely. */
export function buildCsv(rows: string[][]): Uint8Array {
  const esc = (raw: string | number | null | undefined) => {
    const s = String(raw ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const body = rows.map((r) => r.map(esc).join(',')).join('\r\n');
  return new TextEncoder().encode(`\uFEFF${body}`);
}
