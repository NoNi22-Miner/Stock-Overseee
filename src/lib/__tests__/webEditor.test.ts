import assert from 'node:assert/strict';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { buildCsoSheets, buildCsoWorkbook } from '../csoExport';
import { checkAdjustments, checkImport, TEMPLATE_HEADER } from '../itemImport';
import { buildDictionary } from '../recognize';
import type { RecognitionData } from '../recognition';
import { can, DESKTOP_WEB_MIN_WIDTH, isDesktopWeb } from '../roles';
import type { Category, Location, Product, StockRow, Term } from '../types';
import {
  applyBulkLabelOp,
  buildEditableCatalogWorkbook,
  buildRecognitionWorkbook,
  effectiveUnitWeightKg,
  familySiblingIds,
  isMissingWeight,
  parseGuidedCatalogUpdates,
  parseTabularText,
  totalWeightKg,
} from '../webEditor';
import { readXlsx } from '../xlsx';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const CAT_ID = '11111111-1111-4111-8111-111111111111';
const GRADE_A_ID = '22222222-2222-4222-8222-222222222221';
const GRADE_B_ID = '22222222-2222-4222-8222-222222222222';
const LBL_SS400_ID = '33333333-3333-4333-8333-333333333331';
const LBL_GLV_ID = '33333333-3333-4333-8333-333333333332';
const LBL_3_ID = '33333333-3333-4333-8333-333333333333';
const LBL_4_ID = '33333333-3333-4333-8333-333333333334';
const BRAND_KP_ID = '44444444-4444-4444-8444-444444444441';

const PROD_B_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const PROD_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const PROD_OTHER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const LOC_WRH_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

const categories: Category[] = [
  {
    id: CAT_ID,
    name: 'PLAT BESI',
    aliases: ['PLT'],
    size_pattern: [{ name: 'Tebal', unit: 'mm' }, { name: 'Lebar', unit: "'" }, { name: 'Panjang', unit: "'" }],
    default_unit: 'Lembar',
    target_grade_id: null,
  },
];

const terms: Term[] = [
  { id: GRADE_A_ID, kind: 'grade', name: 'A', aliases: [], meaning: null, target_grade_id: null },
  { id: GRADE_B_ID, kind: 'grade', name: 'B', aliases: [], meaning: null, target_grade_id: null },
  { id: LBL_SS400_ID, kind: 'label', name: 'SS400', aliases: [], meaning: null, target_grade_id: null },
  { id: LBL_GLV_ID, kind: 'label', name: 'GALVANIS', aliases: [], meaning: null, target_grade_id: null },
  { id: LBL_3_ID, kind: 'label', name: 'SNI', aliases: [], meaning: null, target_grade_id: null },
  { id: LBL_4_ID, kind: 'label', name: 'EXTRA', aliases: [], meaning: null, target_grade_id: null },
  { id: BRAND_KP_ID, kind: 'brand', name: 'KP', aliases: [], meaning: null, target_grade_id: null },
];

const recData: RecognitionData = {
  categories,
  terms,
  spellings: [],
  defaultGradeId: GRADE_B_ID,
};

const dict = buildDictionary(categories, terms);

const sampleProducts: Product[] = [
  {
    id: PROD_B_ID,
    barcode: 'PLT-001',
    name: "PLAT BESI B · SS400 · 10mm × 4' × 8' · KP",
    unit: 'Lembar',
    min_stock: 5,
    weight_kg: 62.8,
    is_active: true,
    category_id: CAT_ID,
    structured: true,
    grade_id: GRADE_B_ID,
    grade_note: null,
    brand_id: BRAND_KP_ID,
    label_ids: [LBL_SS400_ID],
    mark_ids: [],
    size: ['10mm', "4'", "8'"],
  },
  {
    id: PROD_A_ID,
    barcode: 'PLT-002',
    name: "PLAT BESI A · SS400 · 10mm × 4' × 8' · KP",
    unit: 'Lembar',
    min_stock: 2,
    weight_kg: null,
    is_active: true,
    category_id: CAT_ID,
    structured: true,
    grade_id: GRADE_A_ID,
    grade_note: null,
    brand_id: BRAND_KP_ID,
    label_ids: [LBL_SS400_ID],
    mark_ids: [],
    size: ['10mm', "4'", "8'"],
  },
  {
    id: PROD_OTHER_ID,
    barcode: 'PLT-003',
    name: 'COIL BESI KG',
    unit: 'KG',
    min_stock: 100,
    weight_kg: null,
    is_active: true,
    category_id: CAT_ID,
    structured: false,
    grade_id: null,
    grade_note: null,
    brand_id: null,
    label_ids: [],
    mark_ids: [],
    size: [],
  },
];

const locations: Location[] = [
  { id: LOC_WRH_ID, code: 'WRH', name: 'Main Warehouse', kind: 'warehouse', aliases: [], is_active: true },
];

const sampleStock: StockRow[] = [
  {
    product_id: PROD_B_ID,
    barcode: 'PLT-001',
    product_name: sampleProducts[0].name,
    unit: 'Lembar',
    min_stock: 5,
    weight_kg: 62.8,
    effective_weight_kg: 62.8,
    location_id: LOC_WRH_ID,
    location_code: 'WRH',
    location_name: 'Main Warehouse',
    qty: 10,
    is_low: false,
  },
  {
    product_id: PROD_OTHER_ID,
    barcode: 'PLT-003',
    product_name: sampleProducts[2].name,
    unit: 'KG',
    min_stock: 100,
    weight_kg: null,
    effective_weight_kg: 1,
    location_id: LOC_WRH_ID,
    location_code: 'WRH',
    location_name: 'Main Warehouse',
    qty: 25.5,
    is_low: true,
  },
];

test('Desktop PC Web >= 1024px & designated-role gate enforcement', () => {
  assert.equal(DESKTOP_WEB_MIN_WIDTH, 1024);
  assert.equal(isDesktopWeb('android', 1400), false);
  assert.equal(isDesktopWeb('ios', 1400), false);
  assert.equal(isDesktopWeb('web', 1023), false);
  assert.equal(isDesktopWeb('web', 1024), true);

  assert.equal(can.webEditor('owner', false), true);
  assert.equal(can.webEditor('oversee', true), true);
  assert.equal(can.webEditor('oversee', false), false);
  assert.equal(can.webEditor('staff', true), false);
  assert.equal(can.webEditor('onlooker', true), false);
  assert.equal(can.webEditor(null, true), false);
});

test('Item weight formula handles unit weights, KG fallback, and missing weight counts', () => {
  assert.equal(effectiveUnitWeightKg({ weight_kg: 62.8, unit: 'Lembar' }), 62.8);
  assert.equal(effectiveUnitWeightKg({ weight_kg: null, unit: 'KG' }), 1);
  assert.equal(effectiveUnitWeightKg({ weight_kg: 0.5, unit: 'KG' }), 0.5);
  assert.equal(effectiveUnitWeightKg({ weight_kg: null, unit: 'Pcs' }), 0);

  assert.equal(totalWeightKg(10, { weight_kg: 62.8, unit: 'Lembar' }), 628);
  assert.equal(totalWeightKg(25.5, { weight_kg: null, unit: 'KG' }), 25.5);

  assert.equal(isMissingWeight({ weight_kg: null, unit: 'KG' }), false);
  assert.equal(isMissingWeight({ weight_kg: null, unit: 'Lembar' }), true);
  assert.equal(isMissingWeight({ weight_kg: 0, unit: 'Lembar' }), false);
});

test('Massive label operations preserve <= 3 labels rule and flag overflows', () => {
  const addOk = applyBulkLabelOp([LBL_SS400_ID], [LBL_GLV_ID, LBL_3_ID], 'add');
  assert.equal(addOk.overflow, false);
  assert.deepEqual(addOk.nextIds, [LBL_SS400_ID, LBL_GLV_ID, LBL_3_ID]);

  const addOverflow = applyBulkLabelOp([LBL_SS400_ID, LBL_GLV_ID], [LBL_3_ID, LBL_4_ID], 'add');
  assert.equal(addOverflow.overflow, true);
  assert.equal(addOverflow.nextIds.length, 4);

  const removed = applyBulkLabelOp([LBL_SS400_ID, LBL_GLV_ID], [LBL_SS400_ID], 'remove');
  assert.deepEqual(removed.nextIds, [LBL_GLV_ID]);

  const replaced = applyBulkLabelOp([LBL_SS400_ID, LBL_GLV_ID], [LBL_3_ID], 'replace');
  assert.deepEqual(replaced.nextIds, [LBL_3_ID]);
});

test('familySiblingIds matches all grade variants sharing same familyKey', () => {
  const sibs = familySiblingIds(sampleProducts[0], sampleProducts);
  assert.deepEqual(sibs.sort(), [PROD_A_ID, PROD_B_ID].sort());
});

test('Editable Catalog XLSX contains zero UUIDs, How To Read & Edit tab, autoFilter, and numeric formats', () => {
  const stockById = new Map<string, number>([
    [PROD_B_ID, 10],
    [PROD_A_ID, 0],
    [PROD_OTHER_ID, 25.5],
  ]);
  const bytes = buildEditableCatalogWorkbook(sampleProducts, stockById, dict);
  const unzipped = unzipSync(bytes);
  const workbookXml = strFromU8(unzipped['xl/workbook.xml']);
  const stylesXml = strFromU8(unzipped['xl/styles.xml']);
  const sheet1Xml = strFromU8(unzipped['xl/worksheets/sheet1.xml']);
  const sheet2Xml = strFromU8(unzipped['xl/worksheets/sheet2.xml']);

  assert.ok(workbookXml.includes('Catalog'));
  assert.ok(workbookXml.includes('How To Read &amp; Edit'));
  assert.ok(stylesXml.includes('numFmtId="164" formatCode="#,##0.###"'));
  assert.ok(stylesXml.includes('numFmtId="3"'));
  assert.ok(sheet1Xml.includes('<autoFilter '));
  assert.ok(sheet1Xml.includes('ySplit="1"'));
  assert.equal(UUID_RE.test(sheet1Xml), false, 'Catalog sheet must never export raw UUIDs');
  assert.equal(UUID_RE.test(sheet2Xml), false, 'Guide sheet must never export raw UUIDs');

  const parsedRows = readXlsx(bytes);
  const row1 = parsedRows.find((r) => r[0] === 'PLT-001');
  assert.ok(row1);
  assert.equal(row1[4], 'SS400'); // Label 1
  assert.equal(row1[15], '62.8'); // Weight / Unit (KG)
  assert.equal(row1[16], '10'); // Total Stock
  assert.equal(row1[17], '628'); // Total Weight (KG)
});

test('CSO Export includes weight metrics, Weight / Unit (KG), Label 1-3 on Catalog Opname, and round-trips safely', () => {
  const csoInput = {
    teamName: 'Besi Test',
    locations,
    products: sampleProducts,
    stock: sampleStock,
    movements: [],
    shortages: [],
    transfers: [],
    terms,
  };
  const sheets = buildCsoSheets(csoInput);
  const summary = sheets.find((s) => s.name === 'Summary');
  const stockOnHand = sheets.find((s) => s.name === 'Stock On Hand');
  const opname = sheets.find((s) => s.name === 'Catalog Opname');
  const guide = sheets.find((s) => s.name === 'How To Read & Edit');

  assert.ok(summary && stockOnHand && opname && guide);
  const totalWtRow = summary.rows.find((r) => r[0] === 'Total Stock Weight');
  const missingWtRow = summary.rows.find((r) => r[0] === 'Missing Weight SKUs');
  assert.ok(totalWtRow?.[1].includes('653.5 KG')); // 10*62.8 + 25.5*1
  assert.equal(missingWtRow?.[1], '1'); // PROD_A_ID has no weight and unit is Lembar

  assert.ok(stockOnHand.rows[0].includes('Weight / Unit (KG)'));
  assert.ok(stockOnHand.rows[0].includes('Total Weight (KG)'));
  assert.ok(opname.rows[0].includes('Label 1'));
  assert.ok(opname.rows[0].includes('Label 3'));
  assert.ok(opname.rows[0].includes('Weight / Unit (KG)'));

  // Round-trip Catalog Opname back through checkAdjustments (editing PLT-001 qty -> 14)
  const editedOpname = opname.rows.map((r) => [...r]);
  const pltRow = editedOpname.find((r) => r[0] === 'PLT-001');
  assert.ok(pltRow);
  const qtyIdx = editedOpname[0].indexOf('Qty');
  pltRow[qtyIdx] = '14';

  const adj = checkAdjustments(editedOpname, dict, sampleProducts, {
    places: [{ id: LOC_WRH_ID, code: 'WRH', name: 'Main Warehouse', aliases: [] }],
    defaultLocation: { id: LOC_WRH_ID, code: 'WRH', name: 'Main Warehouse', aliases: [] },
  });
  const matched = adj.rows.find((r) => r.barcode === 'PLT-001');
  assert.equal(matched?.status, 'adjust');
  assert.equal(matched?.productId, PROD_B_ID);
  assert.equal(matched?.qty, 14);

  // Full CSO workbook builds valid zip without errors
  const bytes = buildCsoWorkbook(csoInput);
  assert.ok(bytes.byteLength > 500);
});

test('Guided Catalog Update & Excel TSV Paste detect updates, overflows, and missing items without duplicate creation', () => {
  const pasted = parseTabularText(
    [
      'Code\tItem Name\tLabel 1\tLabel 2\tLabel 3\tLabel 4\tWeight / Unit (KG)',
      "PLT-002\tPLAT BESI A · SS400 · 10mm × 4' × 8' · KP\tSS400\t\t\t\t63.5",
      "PLT-001\tPLAT BESI B · SS400 · 10mm × 4' × 8' · KP\tSS400\tGALVANIS\tSNI\tEXTRA\t62.8",
      'UNKNOWN-999\tUNKNOWN ITEM\tSS400\t\t\t\t10',
    ].join('\n'),
  );
  const check = parseGuidedCatalogUpdates(pasted, sampleProducts, dict);
  assert.equal(check.rows[0].status, 'update');
  assert.equal(check.rows[0].patch?.weight_kg, 63.5);
  assert.equal(check.rows[1].status, 'exceeds_labels');
  assert.equal(check.rows[2].status, 'not_found');
  assert.equal(check.updates.length, 1);
});

test('itemImport checkImport parses Weight / Unit (KG) column accurately', () => {
  const sheet = [
    TEMPLATE_HEADER,
    ['PLAT BESI', 'A', 'GALVANIS', '', '', '12mm', "4'", "8'", '', '', 'KP', '', 'Lembar', '75.2', '4', 'PLT-NEW-1', '', '', ''],
  ];
  const res = checkImport(sheet, dict, sampleProducts, 'B');
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].status, 'new');
  assert.equal(res.rows[0].item?.weight_kg, 75.2);
});

test('Recognition workbook exports human-readable tabs without raw UUIDs', () => {
  const bytes = buildRecognitionWorkbook(recData, sampleProducts);
  const unzipped = unzipSync(bytes);
  const workbookXml = strFromU8(unzipped['xl/workbook.xml']);
  const sheet1Xml = strFromU8(unzipped['xl/worksheets/sheet1.xml']);
  const sheet2Xml = strFromU8(unzipped['xl/worksheets/sheet2.xml']);
  assert.ok(workbookXml.includes('Categories'));
  assert.ok(workbookXml.includes('Terms'));
  assert.ok(workbookXml.includes('OCR Aliases'));
  assert.ok(workbookXml.includes('How To Read &amp; Edit'));
  assert.equal(UUID_RE.test(sheet1Xml), false);
  assert.equal(UUID_RE.test(sheet2Xml), false);
});
