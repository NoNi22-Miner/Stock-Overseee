const QTY_UNIT_TAIL_RE =
  /^(.*?)(?:\s*[=:;\t|,]\s*|\s+)(\d+(?:[.,]\d+)?)\s*(?:lembar|lbr|batang|btg|pcs|pc|bh|buah|roll|gulung|dus|box|kg|kilogram|unit)?\s*$/i;

const EXPLICIT_SEP_QTY_RE =
  /^(.*?)\s*[=:;\t|]\s*(\d+(?:[.,]\d+)?)\s*(?:lembar|lbr|batang|btg|pcs|pc|bh|buah|roll|gulung|dus|box|kg|kilogram|unit)?\s*$/i;

export type ParsedPaperLine = {
  lineNumber: number;
  raw: string;
  query: string;
  qtyText: string;
};

/**
 * Parses a pasted list of paper DO / opname lines into item query + quantity.
 * Protects size tokens (`15mmx4x8`, `100x50`, `6m`) from being misinterpreted as quantities.
 */
export function parsePaperLines(text: string): ParsedPaperLine[] {
  const out: ParsedPaperLine[] = [];
  const rawLines = text.split(/\r?\n/);
  rawLines.forEach((rawLine, idx) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    const explicit = EXPLICIT_SEP_QTY_RE.exec(trimmed);
    if (explicit && explicit[1].trim().length >= 2) {
      out.push({
        lineNumber: idx + 1,
        raw: trimmed,
        query: explicit[1].trim(),
        qtyText: explicit[2].replace(',', '.'),
      });
      return;
    }

    const tail = QTY_UNIT_TAIL_RE.exec(trimmed);
    if (tail && tail[1].trim().length >= 2) {
      const left = tail[1].trim();
      const qtyCandidate = tail[2].replace(',', '.');
      // Avoid grabbing trailing dimension if someone omitted a separator after 'x'
      if (!/[x×*/]\s*$/i.test(left)) {
        out.push({
          lineNumber: idx + 1,
          raw: trimmed,
          query: left,
          qtyText: qtyCandidate,
        });
        return;
      }
    }

    out.push({
      lineNumber: idx + 1,
      raw: trimmed,
      query: trimmed,
      qtyText: '',
    });
  });
  return out;
}

export type ParsedSheetBatchRow = {
  rowNumber: number;
  source: string;
  barcode: string;
  itemQuery: string;
  qtyText: string;
  gradeText: string;
  rowNote: string;
};

function findHeaderIndex(headers: string[], candidates: string[]): number {
  const norm = headers.map((h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim());
  for (const cand of candidates) {
    const idx = norm.findIndex((h) => h === cand || h.includes(cand));
    if (idx >= 0) return idx;
  }
  return -1;
}

/**
 * Parses rows extracted from `.xlsx` or `.csv` into batch movement/opname entries.
 * Supports flexible header names (Indonesian & English) as well as headerless `[Item/Code, Qty]`.
 */
export function parseSpreadsheetBatchRows(rows: string[][]): ParsedSheetBatchRow[] {
  const nonEmpty = rows
    .map((r, idx) => ({ cells: r.map((c) => String(c ?? '').trim()), rowNumber: idx + 1 }))
    .filter((r) => r.cells.some(Boolean));
  if (!nonEmpty.length) return [];

  const first = nonEmpty[0].cells;
  const barcodeCol = findHeaderIndex(first, ['barcode', 'sku', 'kode', 'item code', 'code']);
  const itemCol = findHeaderIndex(first, ['item', 'product', 'nama barang', 'barang', 'name', 'description', 'desc']);
  const qtyCol = findHeaderIndex(first, ['qty', 'quantity', 'jumlah', 'counted', 'count', 'stok fisik', 'stock']);
  const gradeCol = findHeaderIndex(first, ['grade', 'mutu', 'kualitas']);
  const noteCol = findHeaderIndex(first, ['note', 'catatan', 'keterangan', 'remark', 'reason']);

  const hasHeader = barcodeCol >= 0 || itemCol >= 0 || qtyCol >= 0;
  const dataRows = hasHeader ? nonEmpty.slice(1) : nonEmpty;

  const out: ParsedSheetBatchRow[] = [];
  for (const { cells, rowNumber } of dataRows) {
    const barcode = barcodeCol >= 0 ? (cells[barcodeCol] ?? '') : '';
    const itemQuery =
      itemCol >= 0
        ? (cells[itemCol] ?? '')
        : barcodeCol >= 0
          ? ''
          : (cells[0] ?? '');
    const qtyText =
      qtyCol >= 0
        ? (cells[qtyCol] ?? '').replace(',', '.')
        : !hasHeader
          ? (cells[1] ?? '').replace(',', '.')
          : '';
    const gradeText = gradeCol >= 0 ? (cells[gradeCol] ?? '') : !hasHeader && cells[2] ? cells[2] : '';
    const rowNote = noteCol >= 0 ? (cells[noteCol] ?? '') : '';

    if (!barcode && !itemQuery) continue;
    out.push({
      rowNumber,
      source: cells.filter(Boolean).join(' | '),
      barcode,
      itemQuery: itemQuery || barcode,
      qtyText,
      gradeText,
      rowNote,
    });
  }
  return out;
}
