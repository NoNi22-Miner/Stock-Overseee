import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCustomerCsv,
  buildCustomerDirectoryTable,
  CUSTOMER_EXPORT_HEADERS,
  extractCustomersFromJournalRows,
  formatCustomerSources,
} from '../customerExport';
import { parsePaperLines, parseSpreadsheetBatchRows } from '../paperBatch';
import type { DailyJournalRow } from '../types';
import {
  appendWebNote,
  extractWebNoteKind,
  hasWebNote,
  stripWebNote,
  webActionKindFor,
  webNoteTagForKind,
} from '../webNote';

test('webNote directional tagging, extraction, and anti-pollution stripping', () => {
  assert.equal(webActionKindFor('IN'), 'INPUT');
  assert.equal(webActionKindFor('OUT'), 'OUTPUT');
  assert.equal(webActionKindFor('TRANSFER'), 'TRANSFER');
  assert.equal(webActionKindFor('ADJUST'), 'ADJUST');

  assert.equal(webNoteTagForKind('IN'), 'Updated with WEB (INPUT)');
  assert.equal(webNoteTagForKind('OUT'), 'Updated with WEB (OUTPUT)');
  assert.equal(webNoteTagForKind('TRANSFER'), 'Updated with WEB (TRANSFER)');
  assert.equal(webNoteTagForKind('ADJUST'), 'Updated with WEB (ADJUST)');
  assert.equal(webNoteTagForKind(null), 'Updated with WEB');

  const stampedIn = appendWebNote('DO supplier 102', 'IN');
  assert.equal(stampedIn, 'DO supplier 102 · Updated with WEB (INPUT)');
  assert.equal(hasWebNote(stampedIn), true);
  assert.equal(extractWebNoteKind(stampedIn), 'INPUT');

  // Re-tagging strips old directional tag instead of accumulating
  const switchedToAdjust = appendWebNote(stampedIn, 'ADJUST');
  assert.equal(switchedToAdjust, 'DO supplier 102 · Updated with WEB (ADJUST)');
  assert.equal(extractWebNoteKind(switchedToAdjust), 'ADJUST');

  assert.equal(stripWebNote('Updated with WEB (OUTPUT)'), '');
  assert.equal(stripWebNote('CSO audit · Updated with WEB'), 'CSO audit');
  assert.equal(extractWebNoteKind('CSO audit · Updated with WEB'), null);
});

test('customerExport builds 18-column workbook rows and formula-safe CSV', () => {
  const sampleRow = {
    customer_key: 'PT BAJA KARYA',
    customer_name: 'PT Baja Karya',
    in_overcam: true,
    in_stock_oversee: true,
    overcam_jobs_count: 2,
    muat_count: 1,
    bongkar_count: 1,
    oversee_moves_count: 3,
    in_moves_count: 2,
    out_moves_count: 2,
    adjust_moves_count: 1,
    total_in_qty: 25.5,
    total_out_qty: 12,
    shortage_count: 1,
    containers: ['MSKU1234567'],
    truck_plates: ['B 9999 AA'],
    locations: ['WRH', 'TOKO'],
    doc_refs: ['DJ261221STF0201', 'DO-019'],
    first_seen_at: '2026-12-20T01:00:00.000Z',
    last_seen_at: '2026-12-21T03:30:00.000Z',
  };

  assert.equal(formatCustomerSources(sampleRow), 'OverCam + Stock Oversee');
  const table = buildCustomerDirectoryTable([sampleRow]);
  assert.equal(table.length, 2);
  assert.deepEqual(table[0], CUSTOMER_EXPORT_HEADERS);
  assert.equal(table[0].length, 18);
  assert.equal(table[1][0], 'PT Baja Karya');
  assert.equal(table[1][1], 'OverCam + Stock Oversee');
  assert.equal(table[1][9], '25.5');
  assert.equal(table[1][11], '1');

  const csv = buildCustomerCsv([
    { ...sampleRow, customer_name: '=CMD|evil' },
  ]);
  assert.match(csv, /^Customer Name,Sources,/);
  assert.match(csv, /'=CMD\|evil/);
});

test('extractCustomersFromJournalRows merges case variants across OverCam and Stock Overseee', () => {
  const mkRow = (patch: Partial<DailyJournalRow>): DailyJournalRow => ({
    row_uid: 'r1',
    team_id: 't1',
    journal_at: '2026-12-21T02:00:00.000Z',
    started_at: '2026-12-21T01:45:00.000Z',
    finished_at: '2026-12-21T02:15:00.000Z',
    location_id: 'l1',
    location_code: 'WRH',
    to_location_id: null,
    to_location_code: null,
    row_source: 'movement',
    category: 'output',
    direction: 'OUT',
    status: 'finished',
    journal_code: 'DJ261221STF0201',
    photo_code: null,
    overcam_job_id: null,
    movement_id: 1,
    customer_name: 'Cust ATM',
    container_number: 'TEMU1111111',
    truck_plate: 'B 1234 CD',
    product_id: 'p1',
    item_name: 'Plat Besi 8mm',
    barcode: 'PB-8',
    grade_name: 'B',
    qty: 5,
    unit: 'Lembar',
    doc_type: 'DO',
    doc_number: 'DO-001',
    job_ref: 'DO-001',
    actor_name: 'Budi',
    note: 'Paper DO Out',
    drive_web_view_link: null,
    drive_folder_url: null,
    drive_photos: [],
    ...patch,
  });

  const rows: DailyJournalRow[] = [
    mkRow({
      row_uid: 'ovc-1',
      row_source: 'overcam_job',
      category: 'overcam_muat',
      direction: 'OUT',
      doc_type: 'OVC',
      overcam_job_id: 'job-1',
      customer_name: 'cust atm',
      qty: 4,
    }),
    mkRow({
      row_uid: 'ovc-2',
      row_source: 'drive_media',
      category: 'overcam_muat',
      direction: 'OUT',
      doc_type: 'OVC',
      overcam_job_id: 'job-1',
      customer_name: 'cust atm',
      photo_code: 'DJ261221STF0201P02',
      qty: 4,
    }),
    mkRow({
      row_uid: 'mv-2',
      row_source: 'movement',
      category: 'input',
      direction: 'IN',
      doc_type: 'DO',
      doc_number: 'DO-888',
      journal_code: null,
      job_ref: 'DO-888',
      customer_name: 'Cust ATM',
      container_number: null,
      truck_plate: null,
      journal_at: '2026-12-21T04:00:00.000Z',
      qty: 10,
    }),
  ];

  const out = extractCustomersFromJournalRows(rows);
  assert.equal(out.length, 1);
  assert.equal(out[0].customer_name, 'Cust ATM');
  assert.equal(out[0].in_overcam, true);
  assert.equal(out[0].in_stock_oversee, true);
  assert.equal(out[0].overcam_jobs_count, 1);
  assert.equal(out[0].muat_count, 1);
  assert.equal(out[0].oversee_moves_count, 1);
  assert.equal(out[0].total_in_qty, 10);
  assert.equal(out[0].total_out_qty, 8);
});

test('paperBatch parses pasted DO lines and tabular Excel/CSV batch sheets', () => {
  const pasted = parsePaperLines([
    'Plat besi 8mm x 4ft x 8ft = 5',
    '15mmx4x8 KP NS : 12 Lembar',
    'CNP 100x50x20x2.3mm\t8 pcs',
    '15mmx4x8 KP NS',
  ].join('\n'));

  assert.equal(pasted.length, 4);
  assert.deepEqual(pasted[0], {
    lineNumber: 1,
    raw: 'Plat besi 8mm x 4ft x 8ft = 5',
    query: 'Plat besi 8mm x 4ft x 8ft',
    qtyText: '5',
  });
  assert.deepEqual(pasted[1], {
    lineNumber: 2,
    raw: '15mmx4x8 KP NS : 12 Lembar',
    query: '15mmx4x8 KP NS',
    qtyText: '12',
  });
  assert.deepEqual(pasted[2], {
    lineNumber: 3,
    raw: 'CNP 100x50x20x2.3mm\t8 pcs',
    query: 'CNP 100x50x20x2.3mm',
    qtyText: '8',
  });
  assert.deepEqual(pasted[3], {
    lineNumber: 4,
    raw: '15mmx4x8 KP NS',
    query: '15mmx4x8 KP NS',
    qtyText: '',
  });

  const sheetWithHeaders = parseSpreadsheetBatchRows([
    ['Kode', 'Nama Barang', 'Grade', 'Jumlah', 'Catatan'],
    ['PB-01', 'Plat Besi 8mm', 'A', '15,5', 'DO 19'],
    ['', '', '', '', ''],
  ]);
  assert.equal(sheetWithHeaders.length, 1);
  assert.deepEqual(sheetWithHeaders[0], {
    rowNumber: 2,
    source: 'PB-01 | Plat Besi 8mm | A | 15,5 | DO 19',
    barcode: 'PB-01',
    itemQuery: 'Plat Besi 8mm',
    qtyText: '15.5',
    gradeText: 'A',
    rowNote: 'DO 19',
  });

  const headerless = parseSpreadsheetBatchRows([
    ['15mmx4x8 KP NS', '7'],
  ]);
  assert.equal(headerless.length, 1);
  assert.equal(headerless[0].itemQuery, '15mmx4x8 KP NS');
  assert.equal(headerless[0].qtyText, '7');
});
