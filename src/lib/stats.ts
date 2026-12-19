import { listCategories, listLocations, listMovementTrends, listProducts, lowStockByProduct } from './api';
import { supabase } from './supabase';
import type { Category, DailyMovementTrend, Location, Product } from './types';

/** What "moving" is measured in: quantity moved, or number of movements. */
export type Metric = 'qty' | 'times';

export type DayStat = { qty: number; times: number; in: number; out: number; transfer: number };

export type ItemStats = {
  product: Product;
  total: DayStat;
  days: DayStat[]; // one entry per day of the month
};

export type MonthStats = {
  year: number;
  month: number; // 0-11
  daysInMonth: number;
  items: ItemStats[]; // every active product, plus inactive ones that moved
  allDays: DayStat[]; // all items together (times are meaningful; qty mixes units)
  totalMoves: number;
  itemsMoved: number;
  lowStock: number;
  categories: Category[];
  lowByProduct: Record<string, number>; // product id -> locations at or below minimum (now)
};

/** Category filter: a category id, 'none' for uncategorized, or null for all. */
export type CategoryFilter = string | 'none' | null;

const empty = (): DayStat => ({ qty: 0, times: 0, in: 0, out: 0, transfer: 0 });

function add(a: DayStat, b: DayStat) {
  a.qty += b.qty;
  a.times += b.times;
  a.in += b.in;
  a.out += b.out;
  a.transfer += b.transfer;
}

function deviceTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

type DailyRow = {
  product_id: string;
  day: string; // YYYY-MM-DD in the device time zone
  in_qty: number | string;
  out_qty: number | string;
  transfer_qty: number | string;
  moves: number | string;
};

/** One row per product per day. The server returns at most 1000 rows unless this pages. */
async function movementDaily(fromIso: string, toIso: string, tz: string): Promise<DailyRow[]> {
  const out: DailyRow[] = [];
  for (let start = 0; ; start += 1000) {
    const res = await supabase
      .rpc('movement_daily', { p_from: fromIso, p_to: toIso, p_tz: tz })
      .order('day')
      .order('product_id')
      .range(start, start + 999);
    if (res.error) throw new Error(res.error.message);
    const rows = (res.data ?? []) as DailyRow[];
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

/** Movement for one calendar month (the dashboard "resets" every month). */
export async function loadMonthStats(year: number, month: number): Promise<MonthStats> {
  const from = new Date(year, month, 1);
  const to = new Date(year, month + 1, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const [dailyRows, products, lowByProduct, categories] = await Promise.all([
    movementDaily(from.toISOString(), to.toISOString(), deviceTimeZone()),
    listProducts(),
    lowStockByProduct(),
    listCategories(),
  ]);

  const byId = new Map<string, ItemStats>();
  for (const p of products) {
    byId.set(p.id, {
      product: { ...p, min_stock: Number(p.min_stock) },
      total: empty(),
      days: Array.from({ length: daysInMonth }, empty),
    });
  }

  const allDays = Array.from({ length: daysInMonth }, empty);
  for (const r of dailyRows) {
    const item = byId.get(r.product_id);
    const dayIndex = Number(r.day.slice(8, 10)) - 1;
    if (!item || dayIndex < 0 || dayIndex >= daysInMonth) continue;
    const s: DayStat = {
      in: Number(r.in_qty),
      out: Number(r.out_qty),
      transfer: Number(r.transfer_qty),
      qty: Number(r.in_qty) + Number(r.out_qty) + Number(r.transfer_qty),
      times: Number(r.moves),
    };
    add(item.days[dayIndex], s);
    add(item.total, s);
    add(allDays[dayIndex], s);
  }

  // Inactive products only matter if they moved this month.
  const items = [...byId.values()].filter((i) => i.product.is_active || i.total.times > 0);
  const totalMoves = items.reduce((n, i) => n + i.total.times, 0);
  const itemsMoved = items.filter((i) => i.total.times > 0).length;
  const lowStock = Object.values(lowByProduct).reduce((n, c) => n + c, 0);

  return { year, month, daysInMonth, items, allDays, totalMoves, itemsMoved, lowStock, categories, lowByProduct };
}

const inCategory = (p: Product, filter: CategoryFilter) =>
  filter === null || (filter === 'none' ? !p.category_id : p.category_id === filter);

/** The month's stats limited to one category (or all), with totals recomputed. */
export function scopeToCategory(stats: MonthStats, filter: CategoryFilter): MonthStats {
  if (filter === null) return stats;
  const items = stats.items.filter((i) => inCategory(i.product, filter));
  const allDays = Array.from({ length: stats.daysInMonth }, empty);
  for (const i of items) i.days.forEach((d, n) => add(allDays[n], d));
  return {
    ...stats,
    items,
    allDays,
    totalMoves: items.reduce((n, i) => n + i.total.times, 0),
    itemsMoved: items.filter((i) => i.total.times > 0).length,
    lowStock: items.reduce((n, i) => n + (stats.lowByProduct[i.product.id] ?? 0), 0),
  };
}

export type CategoryTotal = { id: string | 'none'; name: string; total: DayStat; products: number };

/** Movement per category this month, busiest first; includes categories that did not move. */
export function byCategory(stats: MonthStats, metric: Metric): CategoryTotal[] {
  const rows = new Map<string, CategoryTotal>();
  for (const c of stats.categories) rows.set(c.id, { id: c.id, name: c.name, total: empty(), products: 0 });
  for (const i of stats.items) {
    const key = i.product.category_id && rows.has(i.product.category_id) ? i.product.category_id : 'none';
    if (!rows.has(key)) rows.set(key, { id: 'none', name: 'Uncategorized', total: empty(), products: 0 });
    const row = rows.get(key)!;
    add(row.total, i.total);
    row.products += 1;
  }
  return [...rows.values()]
    .filter((r) => r.id !== 'none' || r.products > 0)
    .sort((a, b) => value(b.total, metric) - value(a.total, metric) || a.name.localeCompare(b.name));
}

const value = (s: DayStat, metric: Metric) => (metric === 'qty' ? s.qty : s.times);

export function mostMoving(stats: MonthStats, metric: Metric, n = 5) {
  return stats.items
    .filter((i) => value(i.total, metric) > 0)
    .sort((a, b) => value(b.total, metric) - value(a.total, metric) || a.product.name.localeCompare(b.product.name))
    .slice(0, n);
}

/** Least moving active products, including those that did not move at all. */
export function leastMoving(stats: MonthStats, metric: Metric, n = 5) {
  return stats.items
    .filter((i) => i.product.is_active)
    .sort((a, b) => value(a.total, metric) - value(b.total, metric) || a.product.name.localeCompare(b.product.name))
    .slice(0, n);
}

export function movedItems(stats: MonthStats, metric: Metric) {
  return mostMoving(stats, metric, Number.POSITIVE_INFINITY);
}

export { value as metricValue };

export type TrendWindow = '7d' | '30d' | 'month';

export type MovementTrendsResult = {
  days: DailyMovementTrend[];
  locations: Location[];
  totals: {
    inQty: number;
    outQty: number;
    transferQty: number;
    adjustQty: number;
    inMoves: number;
    outMoves: number;
    transferMoves: number;
    adjustMoves: number;
    totalMoves: number;
  };
};

function toLocalYmd(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export async function loadMovementTrends(opts: {
  window: TrendWindow;
  year?: number;
  month?: number;
  locationId?: string | null;
}): Promise<MovementTrendsResult> {
  const now = new Date();
  let start: Date;
  let endExclusive: Date;
  if (opts.window === 'month') {
    const y = opts.year ?? now.getFullYear();
    const m = opts.month ?? now.getMonth();
    start = new Date(y, m, 1, 0, 0, 0, 0);
    endExclusive = new Date(y, m + 1, 1, 0, 0, 0, 0);
  } else {
    const span = opts.window === '7d' ? 7 : 30;
    endExclusive = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (span - 1), 0, 0, 0, 0);
  }

  const [rawRows, locations] = await Promise.all([
    listMovementTrends({
      fromIso: start.toISOString(),
      toIso: endExclusive.toISOString(),
      tz: deviceTimeZone(),
      locationId: opts.locationId ?? null,
    }),
    listLocations(true),
  ]);

  const byDay = new Map<string, DailyMovementTrend>();
  for (const r of rawRows) byDay.set(r.day, r);

  const days: DailyMovementTrend[] = [];
  for (const cur = new Date(start); cur < endExclusive; cur.setDate(cur.getDate() + 1)) {
    const key = toLocalYmd(cur);
    const existing = byDay.get(key);
    days.push(
      existing ?? {
        day: key,
        in_qty: 0,
        out_qty: 0,
        transfer_qty: 0,
        adjust_qty: 0,
        in_moves: 0,
        out_moves: 0,
        transfer_moves: 0,
        adjust_moves: 0,
        total_moves: 0,
      },
    );
  }

  const totals = days.reduce(
    (acc, d) => {
      acc.inQty += d.in_qty;
      acc.outQty += d.out_qty;
      acc.transferQty += d.transfer_qty;
      acc.adjustQty += d.adjust_qty;
      acc.inMoves += d.in_moves;
      acc.outMoves += d.out_moves;
      acc.transferMoves += d.transfer_moves;
      acc.adjustMoves += d.adjust_moves;
      acc.totalMoves += d.total_moves;
      return acc;
    },
    {
      inQty: 0,
      outQty: 0,
      transferQty: 0,
      adjustQty: 0,
      inMoves: 0,
      outMoves: 0,
      transferMoves: 0,
      adjustMoves: 0,
      totalMoves: 0,
    },
  );

  return { days, locations, totals };
}
