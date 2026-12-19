// Small, dependency-free charts drawn with Views.
// Specs: one hue, bars <= 24px with a 4px rounded data end (square at the baseline),
// a 2px gap between touching columns, hairline gridlines, text in ink colors only.
import { useState } from 'react';
import { Pressable, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { chart, colors, fs, themed } from '../lib/theme';
import { formatQty } from '../lib/api';
import type { DayStat, Metric } from '../lib/stats';
import type { DailyMovementTrend } from '../lib/types';
import { Text } from './ui';

export { chart };

/** Round up to 1, 2, 2.5 or 5 × 10^n so axis ticks are clean numbers. */
export function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

export function compact(n: number) {
  if (Math.abs(n) >= 1_000_000) return `${formatQty(Math.round(n / 100_000) / 10)}M`;
  if (Math.abs(n) >= 10_000) return `${formatQty(Math.round(n / 100) / 10)}K`;
  return formatQty(Math.round(n * 1000) / 1000);
}

// Stat tile ----------------------------------------------------------------------

export function StatTile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <View style={s.tile} accessible accessibilityLabel={`${label}: ${value}${note ? `, ${note}` : ''}`}>
      <Text style={s.tileLabel}>{label}</Text>
      <Text style={s.tileValue}>{value}</Text>
      {note && <Text style={s.tileNote}>{note}</Text>}
    </View>
  );
}

// Ranked horizontal bars --------------------------------------------------------------

export type RankedRow = { key: string; label: string; value: number; unit?: string; onPress?: () => void };

export function RankedBars({ rows, emptyText }: { rows: RankedRow[]; emptyText: string }) {
  const max = Math.max(...rows.map((r) => r.value), 0);
  if (!rows.length) return <Text style={s.empty}>{emptyText}</Text>;
  return (
    <View style={{ gap: 10 }}>
      {rows.map((r, i) => {
        const share = max > 0 ? r.value / max : 0;
        return (
          <Pressable
            key={r.key}
            onPress={r.onPress}
            accessibilityRole="button"
            accessibilityLabel={`${i + 1}. ${r.label}: ${formatQty(r.value)}${r.unit ? ` ${r.unit}` : ''}`}
            style={({ pressed }) => [{ gap: 4 }, pressed && { opacity: 0.6 }]}
          >
            <Text style={s.rankLabel} numberOfLines={1}>
              <Text style={s.rankNo}>{i + 1}. </Text>
              {r.label}
            </Text>
            {/* Longest bar takes 75% of the row, leaving room for the value at its tip. */}
            <View style={s.rankBarRow}>
              {r.value > 0 && <View style={[s.rankBar, { width: `${share * 75}%` }]} />}
              <Text style={s.rankValue}>
                {compact(r.value)}
                {r.unit ? <Text style={s.rankUnit}> {r.unit}</Text> : null}
              </Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

// Daily columns (one per day of the month) ----------------------------------------

const Y_AXIS_W = 34;

export function DailyColumns({
  days,
  metric,
  unit,
  monthLabel,
  height = 96,
}: {
  days: DayStat[];
  metric: Metric;
  unit?: string;
  monthLabel: (day: number) => string;
  height?: number;
}) {
  const [width, setWidth] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);

  const values = days.map((d) => (metric === 'qty' ? d.qty : d.times));
  const total = values.reduce((a, b) => a + b, 0);
  const top = niceMax(Math.max(...values, 0));
  const plotW = Math.max(0, width - Y_AXIS_W);
  const slot = days.length ? plotW / days.length : 0;
  const barW = Math.max(1, Math.min(24, slot - 2));
  const unitText = metric === 'qty' ? (unit ?? '') : 'moves';

  const busiest = values.indexOf(Math.max(...values));
  const summary =
    total > 0
      ? `Total ${formatQty(total)} ${unitText}. Busiest day ${monthLabel(busiest + 1)} with ${formatQty(values[busiest])}.`
      : 'No movement this month.';

  const sel = selected != null ? days[selected] : null;
  const readout = sel
    ? `${monthLabel(selected! + 1)}: ${formatQty(values[selected!])} ${unitText}` +
      (metric === 'qty'
        ? `  (in ${formatQty(sel.in)} · out ${formatQty(sel.out)} · transfer ${formatQty(sel.transfer)})`
        : `  (${formatQty(sel.qty)} units)`)
    : `Total ${formatQty(total)} ${unitText} · tap a day for details`;

  const ticks = [1, 8, 15, 22, 29].filter((d) => d <= days.length);

  return (
    <View
      onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
      accessible
      accessibilityLabel={summary}
    >
      <Text style={s.readout} numberOfLines={2}>
        {readout}
      </Text>
      <View style={{ height, flexDirection: 'row' }}>
        {/* Y axis labels */}
        <View style={{ width: Y_AXIS_W, height }}>
          {[top, top / 2, 0].map((t, i) => (
            <Text key={i} style={[s.yTick, { top: (i * height) / 2 - 7 }]}>
              {compact(t)}
            </Text>
          ))}
        </View>
        {/* Plot */}
        <View style={{ flex: 1, height }}>
          {[0, 0.5].map((f) => (
            <View key={f} style={[s.grid, { top: f * height }]} />
          ))}
          <View style={[s.baseline, { top: height - 1 }]} />
          <View style={{ flexDirection: 'row', height, alignItems: 'flex-end' }}>
            {values.map((v, i) => {
              const h = v > 0 ? Math.max(2, (v / top) * height) : 0;
              const r = Math.min(4, h / 2, barW / 2);
              return (
                <Pressable
                  key={i}
                  onPress={() => setSelected(selected === i ? null : i)}
                  style={{ width: slot, height, justifyContent: 'flex-end', alignItems: 'center' }}
                  hitSlop={{ top: 8, bottom: 8 }}
                  accessibilityLabel={`${monthLabel(i + 1)}: ${formatQty(v)} ${unitText}`}
                >
                  {h > 0 && (
                    <View
                      style={{
                        width: barW,
                        height: h,
                        backgroundColor: selected === i ? chart.barActive : chart.bar,
                        borderTopLeftRadius: r,
                        borderTopRightRadius: r,
                      }}
                    />
                  )}
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>
      {/* X axis day labels */}
      <View style={{ height: Math.max(16, fs(10) + 6), marginLeft: Y_AXIS_W }}>
        {ticks.map((d) => (
          <Text key={d} style={[s.xTick, { left: (d - 0.5) * slot - 12 }]}>
            {d}
          </Text>
        ))}
      </View>
    </View>
  );
}

const s = themed(() =>
  StyleSheet.create({
    tile: {
      flexGrow: 1,
      flexBasis: 140,
      backgroundColor: colors.card,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      padding: 14,
      gap: 2,
    },
    tileLabel: { color: chart.inkSecondary, fontSize: fs(13), fontWeight: '600' },
    tileValue: { color: chart.ink, fontSize: fs(26), fontWeight: '700' },
    tileNote: { color: chart.inkMuted, fontSize: fs(12) },
    empty: { color: chart.inkMuted, paddingVertical: 12 },
    rankLabel: { color: chart.ink, fontSize: fs(14), fontWeight: '600' },
    rankNo: { color: chart.inkMuted, fontWeight: '600' },
    rankBarRow: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 16 },
    rankBar: {
      height: 12,
      backgroundColor: chart.bar,
      borderTopRightRadius: 4,
      borderBottomRightRadius: 4,
      minWidth: 2,
    },
    rankValue: { color: chart.ink, fontSize: fs(13), fontWeight: '700', fontVariant: ['tabular-nums'] },
    rankUnit: { color: chart.inkMuted, fontWeight: '400' },
    readout: { color: chart.inkSecondary, fontSize: fs(12), marginBottom: 6, minHeight: fs(16) },
    yTick: { position: 'absolute', right: 6, color: chart.inkMuted, fontSize: fs(10), fontVariant: ['tabular-nums'] },
    grid: { position: 'absolute', left: 0, right: 0, height: StyleSheet.hairlineWidth, backgroundColor: chart.grid },
    baseline: { position: 'absolute', left: 0, right: 0, height: 1, backgroundColor: chart.axis },
    xTick: {
      position: 'absolute',
      width: 24,
      textAlign: 'center',
      color: chart.inkMuted,
      fontSize: fs(10),
      fontVariant: ['tabular-nums'],
    },
    legendRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginBottom: 8,
    },
    legendChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.bg,
    },
    legendDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
    },
    legendTxt: {
      fontSize: fs(11),
      fontWeight: '700',
      color: colors.text,
    },
  }),
);

export type TrendSeriesFilter = 'ALL' | 'IN' | 'OUT' | 'TRANSFER' | 'ADJUST';

const TREND_SERIES: {
  key: Exclude<TrendSeriesFilter, 'ALL'>;
  label: string;
  color: string;
}[] = [
  { key: 'IN', label: 'IN', color: '#16A34A' },
  { key: 'OUT', label: 'OUT', color: '#E11D48' },
  { key: 'TRANSFER', label: 'TRANSFER', color: '#2563EB' },
  { key: 'ADJUST', label: 'ADJUST', color: '#D97706' },
];

export function MovementTrendChart({
  days,
  metric,
  height = 148,
}: {
  days: DailyMovementTrend[];
  metric: Metric;
  height?: number;
}) {
  const [width, setWidth] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const [series, setSeries] = useState<TrendSeriesFilter>('ALL');

  const pickVal = (d: DailyMovementTrend, k: Exclude<TrendSeriesFilter, 'ALL'>) => {
    if (metric === 'qty') {
      if (k === 'IN') return d.in_qty;
      if (k === 'OUT') return d.out_qty;
      if (k === 'TRANSFER') return d.transfer_qty;
      return d.adjust_qty;
    }
    if (k === 'IN') return d.in_moves;
    if (k === 'OUT') return d.out_moves;
    if (k === 'TRANSFER') return d.transfer_moves;
    return d.adjust_moves;
  };

  const activeKeys = series === 'ALL' ? TREND_SERIES.map((x) => x.key) : [series];
  const dayTotals = days.map((d) => activeKeys.reduce((sum, k) => sum + pickVal(d, k), 0));
  const totalSum = dayTotals.reduce((a, b) => a + b, 0);
  const top = niceMax(Math.max(...dayTotals, 0));
  const plotW = Math.max(0, width - Y_AXIS_W);
  const slot = days.length ? plotW / days.length : 0;
  const barW = Math.max(3, Math.min(24, slot - 2));

  const formatDayShort = (ymd: string) => {
    const [, m, d] = ymd.split('-');
    return `${Number(d)}/${Number(m)}`;
  };

  const sel = selected != null && days[selected] ? days[selected] : null;
  const totalIn = days.reduce((n, d) => n + pickVal(d, 'IN'), 0);
  const totalOut = days.reduce((n, d) => n + pickVal(d, 'OUT'), 0);
  const net = totalIn - totalOut;
  const unitLbl = metric === 'qty' ? 'units' : 'moves';

  const readout = sel
    ? `${sel.day}: IN ${compact(pickVal(sel, 'IN'))} · OUT ${compact(pickVal(sel, 'OUT'))} · TRF ${compact(pickVal(sel, 'TRANSFER'))} · ADJ ${compact(pickVal(sel, 'ADJUST'))}`
    : `IN ${compact(totalIn)} · OUT ${compact(totalOut)} · Net ${net >= 0 ? '+' : ''}${compact(net)} ${unitLbl} · tap a bar`;

  const step = Math.max(1, Math.ceil(days.length / 6));
  const tickIdx = days.map((_, i) => i).filter((i) => i === 0 || i === days.length - 1 || i % step === 0);

  return (
    <View onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}>
      <View style={s.legendRow}>
        <Pressable
          onPress={() => setSeries('ALL')}
          style={[s.legendChip, series === 'ALL' && { borderColor: colors.primary, backgroundColor: '#EFF6FF' }]}
        >
          <Text style={s.legendTxt}>All ({compact(totalSum)})</Text>
        </Pressable>
        {TREND_SERIES.map((cfg) => {
          const sum = days.reduce((acc, d) => acc + pickVal(d, cfg.key), 0);
          const active = series === cfg.key;
          return (
            <Pressable
              key={cfg.key}
              onPress={() => setSeries(series === cfg.key ? 'ALL' : cfg.key)}
              style={[s.legendChip, active && { borderColor: cfg.color, backgroundColor: '#F8FAFC' }]}
            >
              <View style={[s.legendDot, { backgroundColor: cfg.color }]} />
              <Text style={s.legendTxt}>
                {cfg.label} ({compact(sum)})
              </Text>
            </Pressable>
          );
        })}
      </View>

      <Text style={s.readout} numberOfLines={2}>
        {readout}
      </Text>

      <View style={{ height, flexDirection: 'row' }}>
        <View style={{ width: Y_AXIS_W, height }}>
          {[top, top / 2, 0].map((t, i) => (
            <Text key={i} style={[s.yTick, { top: (i * height) / 2 - 7 }]}>
              {compact(t)}
            </Text>
          ))}
        </View>
        <View style={{ flex: 1, height }}>
          {[0, 0.5].map((f) => (
            <View key={f} style={[s.grid, { top: f * height }]} />
          ))}
          <View style={[s.baseline, { top: height - 1 }]} />
          <View style={{ flexDirection: 'row', height, alignItems: 'flex-end' }}>
            {days.map((d, i) => {
              const total = dayTotals[i];
              const barH = total > 0 ? Math.max(3, (total / top) * height) : 0;
              const isSel = selected === i;
              const segments = TREND_SERIES.filter((cfg) => activeKeys.includes(cfg.key))
                .map((cfg) => ({
                  key: cfg.key,
                  color: cfg.color,
                  val: pickVal(d, cfg.key),
                }))
                .filter((seg) => seg.val > 0);
              const r = Math.min(4, barH / 2, barW / 2);

              return (
                <Pressable
                  key={d.day}
                  onPress={() => setSelected(isSel ? null : i)}
                  style={{ width: slot, height, justifyContent: 'flex-end', alignItems: 'center' }}
                  hitSlop={{ top: 8, bottom: 8 }}
                >
                  {barH > 0 && (
                    <View
                      style={{
                        width: barW,
                        height: barH,
                        borderTopLeftRadius: r,
                        borderTopRightRadius: r,
                        overflow: 'hidden',
                        flexDirection: 'column-reverse',
                        borderWidth: isSel ? 1.5 : 0,
                        borderColor: '#0F172A',
                      }}
                    >
                      {segments.map((seg) => (
                        <View
                          key={seg.key}
                          style={{
                            width: '100%',
                            flexGrow: seg.val,
                            backgroundColor: seg.color,
                          }}
                        />
                      ))}
                    </View>
                  )}
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>

      <View style={{ height: Math.max(18, fs(10) + 6), marginLeft: Y_AXIS_W }}>
        {tickIdx.map((idx) => (
          <Text key={idx} style={[s.xTick, { left: (idx + 0.5) * slot - 16, width: 32 }]}>
            {formatDayShort(days[idx].day)}
          </Text>
        ))}
      </View>
    </View>
  );
}
