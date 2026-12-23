// Pure multi-sheet OOXML (.xlsx) builder & Year-Branched eXData archive partitioner
// for Supabase Edge Functions (Deno / npm:fflate).
import { strToU8, zipSync } from 'npm:fflate@0.8.2';

export type XlsxSheet = { name: string; rows: string[][] };

function xmlEsc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colRef(idx: number): string {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function safeSheetName(name: string, index: number, used: Set<string>): string {
  const cleaned =
    (name || `Sheet${index + 1}`)
      .replace(/[\\/?*[\]:]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 31) || `Sheet${index + 1}`;
  let candidate = cleaned;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` ${n++}`;
    candidate = `${cleaned.slice(0, 31 - suffix.length)}${suffix}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export function buildMultiSheetXlsx(sheets: XlsxSheet[]): Uint8Array {
  const used = new Set<string>();
  const normalized = (sheets.length ? sheets : [{ name: 'Sheet1', rows: [] }]).map((s, idx) => ({
    name: safeSheetName(s.name, idx, used),
    rows: s.rows,
  }));

  const sheetFiles: Record<string, Uint8Array> = {};
  const workbookSheets: string[] = [];
  const workbookRels: string[] = [];
  const contentTypeOverrides: string[] = [];

  normalized.forEach((sheet, idx) => {
    const sheetNo = idx + 1;
    const rowsXml = sheet.rows
      .map((row, rIdx) => {
        const rNum = rIdx + 1;
        const cells = row
          .map((val, cIdx) => {
            const ref = `${colRef(cIdx)}${rNum}`;
            return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(val)}</t></is></c>`;
          })
          .join('');
        return `<row r="${rNum}">${cells}</row>`;
      })
      .join('');

    const xml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<sheetData>${rowsXml}</sheetData>` +
      `</worksheet>`;

    sheetFiles[`xl/worksheets/sheet${sheetNo}.xml`] = strToU8(xml);
    workbookSheets.push(`<sheet name="${xmlEsc(sheet.name)}" sheetId="${sheetNo}" r:id="rId${sheetNo}"/>`);
    workbookRels.push(
      `<Relationship Id="rId${sheetNo}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetNo}.xml"/>`,
    );
    contentTypeOverrides.push(
      `<Override PartName="/xl/worksheets/sheet${sheetNo}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    );
  });

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    contentTypeOverrides.join('') +
    `</Types>`;

  const rootRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const workbook =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>${workbookSheets.join('')}</sheets>` +
    `</workbook>`;

  const wbRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    workbookRels.join('') +
    `</Relationships>`;

  return zipSync(
    {
      '[Content_Types].xml': strToU8(contentTypes),
      '_rels/.rels': strToU8(rootRels),
      'xl/workbook.xml': strToU8(workbook),
      'xl/_rels/workbook.xml.rels': strToU8(wbRels),
      ...sheetFiles,
    },
    { level: 6 },
  );
}

export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function cleanFileToken(raw: string | null | undefined, fallback: string, maxLen = 40): string {
  return (
    (raw ?? '')
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, maxLen) || fallback
  );
}

export type CompiledExDataPayload = {
  team_id: string;
  compiled_at: string;
  compiled_by: string;
  tz: string;
  reason: string | null;
  years: string[];
  product: {
    id: string;
    barcode: string;
    name: string;
    unit: string;
    min_stock: number;
    is_active: boolean;
    structured: boolean;
    category: string | null;
    grade: string | null;
    brand: string | null;
    labels?: string[];
    marks?: string[];
    grade_note?: string | null;
    size?: string[];
    created_at?: string;
    archived_at?: string | null;
    archived_reason?: string | null;
  };
  aliases: string[];
  stock_levels: {
    location_id: string;
    location_code: string;
    location_name: string;
    qty: number;
    updated_at?: string | null;
  }[];
  movements: Record<string, unknown>[];
  transfers: Record<string, unknown>[];
  shortages: Record<string, unknown>[];
  overcam_lines: Record<string, unknown>[];
  drive_media: Record<string, unknown>[];
  notarized_revisions: Record<string, unknown>[];
};

export type ExDataUploadBucket = {
  archive_year: string;
  branch_code: string;
  folder_name: string; // e.g. "eXData 2024"
  folder_path: string; // e.g. "eXData 2024/WRH"
  xlsx_filename: string;
  manifest_filename: string;
  xlsx_bytes: Uint8Array;
  manifest_json: string;
  sha256_hash: string;
  row_count: number;
  summary_json: Record<string, unknown>;
};

const s = (v: unknown) => (v == null ? '' : String(v));

function buildBucketSheets(
  payload: CompiledExDataPayload,
  year: string,
  branchCode: string,
  movements: Record<string, unknown>[],
  transfers: Record<string, unknown>[],
  shortages: Record<string, unknown>[],
  overcam: Record<string, unknown>[],
  media: Record<string, unknown>[],
  revs: Record<string, unknown>[],
): XlsxSheet[] {
  const p = payload.product;
  const stockFiltered =
    branchCode === 'ALL'
      ? payload.stock_levels
      : payload.stock_levels.filter((x) => x.location_code === branchCode);

  const summaryRows: string[][] = [
    ['Field', 'Value', 'Notes'],
    ['Archive Standard', 'Stock Oversee eXData Year-Branched Archive', 'Immutable Master Data Archive'],
    ['Archive Year', year, ''],
    ['Branch Scope', branchCode, branchCode === 'ALL' ? 'Combined multi-branch workbook & master metadata' : `Location ${branchCode}`],
    ['Folder Path', `eXData ${year}/${branchCode}`, 'Inside Owner Google Drive Root'],
    ['Product ID', p.id, 'Preserved for ledger foreign key integrity'],
    ['Product Code / Barcode', p.barcode, ''],
    ['Product Name', p.name, ''],
    ['Unit', p.unit, ''],
    ['Min Stock', s(p.min_stock), ''],
    ['Archive Reason', payload.reason ?? p.archived_reason ?? 'Master Data Deleted / Archived', ''],
    ['Compiled By', payload.compiled_by, ''],
    ['Compiled At', payload.compiled_at, `TZ: ${payload.tz}`],
    ['Movements in Year/Branch', String(movements.length), ''],
    ['Transfers in Year/Branch', String(transfers.length), ''],
    ['Shortages in Year/Branch', String(shortages.length), ''],
    ['OverCam Job Lines in Year/Branch', String(overcam.length), ''],
    ['Drive Proof Media Links', String(media.length), ''],
    ['Notarized Audit Revisions', String(revs.length), ''],
  ];

  const masterRows: string[][] = [
    ['Attribute', 'Value'],
    ['ID', p.id],
    ['Barcode', p.barcode],
    ['Name', p.name],
    ['Unit', p.unit],
    ['Min Stock', s(p.min_stock)],
    ['Structured', p.structured ? 'YES' : 'NO'],
    ['Category', s(p.category)],
    ['Grade', s(p.grade)],
    ['Brand', s(p.brand)],
    ['Labels', (p.labels ?? []).join(', ')],
    ['Marks', (p.marks ?? []).join(', ')],
    ['Size', (p.size ?? []).join(' x ')],
    ['Grade Note', s(p.grade_note)],
    ['Paper Aliases', payload.aliases.join(' | ')],
    ['', ''],
    ['Location Code', 'Location Name', 'Qty On Hand at Archive', 'Last Updated'],
    ...stockFiltered.map((x) => [x.location_code, x.location_name, s(x.qty), s(x.updated_at)]),
  ];

  const movementRows: string[][] = [
    [
      'Movement ID',
      'DateTime',
      'Kind',
      'Detail',
      'Qty',
      'Before',
      'After',
      'From Loc',
      'To Loc',
      'Doc Type',
      'Doc Number',
      'Journal Code',
      'Rev Code',
      'Customer',
      'Container',
      'Staff',
      'Note',
    ],
    ...movements.map((m) => [
      s(m.id),
      s(m.at),
      s(m.kind),
      s(m.detail),
      s(m.qty),
      s(m.qty_before),
      s(m.qty_after),
      s(m.from_code),
      s(m.to_code),
      s(m.doc_type),
      s(m.doc_number),
      s(m.journal_code),
      s(m.rev_code),
      s(m.customer_name),
      s(m.container_number),
      s(m.actor_name),
      s(m.note),
    ]),
  ];

  const transferRows: string[][] = [
    ['Transfer ID', 'Sent At', 'From', 'To', 'Status', 'Sent', 'Received', 'Returned', 'Late', 'Lost', 'Sent By', 'Received By', 'Note'],
    ...transfers.map((t) => [
      s(t.id),
      s(t.sent_at),
      s(t.from_code),
      s(t.to_code),
      s(t.status),
      s(t.qty_sent),
      s(t.qty_received),
      s(t.qty_returned),
      s(t.qty_late),
      s(t.qty_lost),
      s(t.sent_by_name),
      s(t.received_by_name),
      s(t.note),
    ]),
  ];

  const shortageRows: string[][] = [
    ['Shortage ID', 'Scanned At', 'Branch', 'Kind', 'Status', 'Requested', 'Deducted', 'Missing', 'Customer', 'Container', 'Journal Code', 'Staff', 'Resolution'],
    ...shortages.map((x) => [
      s(x.id),
      s(x.scanned_at),
      s(x.branch_code),
      s(x.kind),
      s(x.status),
      s(x.requested_qty),
      s(x.deducted_qty),
      s(x.missing_qty),
      s(x.customer_name),
      s(x.container_number),
      s(x.journal_code),
      s(x.actor_name),
      s(x.resolution_note),
    ]),
  ];

  const overcamRows: string[][] = [
    ['Job ID', 'Type', 'Status', 'Branch', 'Journal Code', 'Rev Code', 'Started At', 'Finished At', 'Customer', 'Container', 'Plate', 'Item Name', 'Qty', 'Unit', 'Photo Code', 'Staff'],
    ...overcam.map((o) => [
      s(o.job_id),
      s(o.job_type),
      s(o.status),
      s(o.branch_code),
      s(o.journal_code),
      s(o.last_rev_code),
      s(o.started_at),
      s(o.finished_at),
      s(o.customer_name),
      s(o.container_number),
      s(o.truck_plate),
      s(o.item_name),
      s(o.qty),
      s(o.unit),
      s(o.photo_code),
      s(o.actor_name),
    ]),
  ];

  const mediaRows: string[][] = [
    ['Captured At', 'Branch', 'Journal Code', 'Photo Code', 'Rev No', 'Category', 'Direction', 'Item', 'Qty', 'Unit', 'Filename', 'Drive File Link', 'Drive Folder Link'],
    ...media.map((d) => [
      s(d.captured_at),
      s(d.branch_code),
      s(d.journal_code),
      s(d.photo_code),
      s(d.rev_number),
      s(d.category),
      s(d.direction),
      s(d.item_name),
      s(d.qty),
      s(d.unit),
      s(d.filename),
      s(d.drive_web_view_link),
      s(d.drive_folder_url),
    ]),
  ];

  const revRows: string[][] = [
    ['Created At', 'Action', 'Rev No', 'Rev Code', 'Reason', 'Actor', 'Web Session', 'SHA-256'],
    ...revs.map((r) => [
      s(r.created_at),
      s(r.action),
      s(r.rev_number),
      s(r.rev_code),
      s(r.reason),
      s(r.actor_name),
      r.is_web ? 'WEB' : 'MOBILE',
      s(r.sha256_hash),
    ]),
  ];

  return [
    { name: 'Summary', rows: summaryRows },
    { name: 'Master Catalog', rows: masterRows },
    { name: 'Movements', rows: movementRows },
    { name: 'Transfers', rows: transferRows },
    { name: 'Shortages', rows: shortageRows },
    { name: 'OverCam Jobs', rows: overcamRows },
    { name: 'Drive Media', rows: mediaRows },
    { name: 'Notarized Audit', rows: revRows },
  ];
}

export async function buildExDataBuckets(
  payload: CompiledExDataPayload,
  archiveDateYmd: string,
): Promise<ExDataUploadBucket[]> {
  const codeTok = cleanFileToken(payload.product.barcode, 'ITEM', 20);
  const nameTok = cleanFileToken(payload.product.name, 'Product', 40);
  const dateTok = cleanFileToken(archiveDateYmd, '20261222', 12);

  const years = payload.years?.length ? payload.years : [dateTok.slice(0, 4) || '2026'];
  const out: ExDataUploadBucket[] = [];

  for (const year of years) {
    const ymMovements = payload.movements.filter((m) => s(m.archive_year) === year);
    const ymTransfers = payload.transfers.filter((t) => s(t.archive_year) === year);
    const ymShortages = payload.shortages.filter((x) => s(x.archive_year) === year);
    const ymOvercam = payload.overcam_lines.filter((o) => s(o.archive_year) === year);
    const ymMedia = payload.drive_media.filter((d) => s(d.archive_year) === year);
    const ymRevs = payload.notarized_revisions.filter((r) => s(r.archive_year) === year);

    const branchSet = new Set<string>();
    for (const m of ymMovements) {
      if (s(m.from_code)) branchSet.add(s(m.from_code));
      if (s(m.to_code)) branchSet.add(s(m.to_code));
      if (!s(m.from_code) && !s(m.to_code) && s(m.branch_code) && s(m.branch_code) !== 'ALL') {
        branchSet.add(s(m.branch_code));
      }
    }
    for (const t of ymTransfers) {
      if (s(t.from_code)) branchSet.add(s(t.from_code));
      if (s(t.to_code)) branchSet.add(s(t.to_code));
    }
    for (const x of ymShortages) {
      if (s(x.branch_code) && s(x.branch_code) !== 'ALL') branchSet.add(s(x.branch_code));
    }
    for (const o of ymOvercam) {
      if (s(o.branch_code) && s(o.branch_code) !== 'ALL') branchSet.add(s(o.branch_code));
    }

    const sortedBranches = [...branchSet].sort();
    // Always create ALL/ folder for each year with multi-branch summary & master metadata,
    // plus individual branch subfolders (e.g. eXData 2024/WRH, eXData 2024/TOKO).
    const targets = ['ALL', ...sortedBranches];

    for (const branchCode of targets) {
      const isAll = branchCode === 'ALL';
      const bMovements = isAll
        ? ymMovements
        : ymMovements.filter((m) => s(m.from_code) === branchCode || s(m.to_code) === branchCode || s(m.branch_code) === branchCode);
      const bTransfers = isAll
        ? ymTransfers
        : ymTransfers.filter((t) => s(t.from_code) === branchCode || s(t.to_code) === branchCode);
      const bShortages = isAll ? ymShortages : ymShortages.filter((x) => s(x.branch_code) === branchCode);
      const bOvercam = isAll ? ymOvercam : ymOvercam.filter((o) => s(o.branch_code) === branchCode);
      const bMedia = isAll ? ymMedia : ymMedia.filter((d) => s(d.branch_code) === branchCode);
      const bRevs = isAll ? ymRevs : payload.notarized_revisions;

      const folderName = `eXData ${year}`;
      const folderPath = `${folderName}/${branchCode}`;
      const baseFilename = isAll
        ? `${codeTok}_${nameTok}_${dateTok}`
        : `${codeTok}_${nameTok}_${branchCode}_${dateTok}`;
      const xlsxFilename = `${baseFilename}.xlsx`;
      const manifestFilename = `${baseFilename}.manifest.json`;

      const sheets = buildBucketSheets(
        payload,
        year,
        branchCode,
        bMovements,
        bTransfers,
        bShortages,
        bOvercam,
        bMedia,
        bRevs,
      );
      const xlsxBytes = buildMultiSheetXlsx(sheets);

      const summaryJson = {
        archive_year: year,
        branch_code: branchCode,
        product_id: payload.product.id,
        product_code: payload.product.barcode,
        product_name: payload.product.name,
        movements_count: bMovements.length,
        transfers_count: bTransfers.length,
        shortages_count: bShortages.length,
        overcam_count: bOvercam.length,
        drive_media_count: bMedia.length,
        revisions_count: bRevs.length,
      };

      const manifestBody = {
        notarized_archive_standard: 'stock-oversee-exdata-v1',
        folder_name: folderName,
        folder_path: folderPath,
        compiled_at: payload.compiled_at,
        compiled_by: payload.compiled_by,
        reason: payload.reason ?? payload.product.archived_reason ?? 'Master Data Archived',
        summary: summaryJson,
        product: payload.product,
        aliases: payload.aliases,
        stock_levels: isAll
          ? payload.stock_levels
          : payload.stock_levels.filter((x) => x.location_code === branchCode),
        movements: bMovements,
        transfers: bTransfers,
        shortages: bShortages,
        overcam_lines: bOvercam,
        drive_media: bMedia,
        notarized_revisions: bRevs,
      };
      const manifestJson = JSON.stringify(manifestBody, null, 2);
      const sha256Hash = await sha256Hex(manifestJson);

      out.push({
        archive_year: year,
        branch_code: branchCode,
        folder_name: folderName,
        folder_path: folderPath,
        xlsx_filename: xlsxFilename,
        manifest_filename: manifestFilename,
        xlsx_bytes: xlsxBytes,
        manifest_json: manifestJson,
        sha256_hash: sha256Hash,
        row_count: bMovements.length + bTransfers.length + bShortages.length + bOvercam.length,
        summary_json: summaryJson,
      });
    }
  }

  return out;
}
