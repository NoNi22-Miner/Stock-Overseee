import { View } from 'react-native';
import { formatQty } from '../lib/api';
import { colors, fs, kindColor } from '../lib/theme';
import type { MovementRow } from '../lib/types';
import { styles, Text } from './ui';

export function describeMove(m: MovementRow) {
  if (m.kind === 'ADJUST') return `ADJUST ${m.to_code ?? m.from_code}`;
  if (m.kind === 'IN' && m.detail === 'receive') return `RECEIVED → ${m.to_code}`;
  if (m.kind === 'IN' && m.detail === 'return') return `RETURNED → ${m.to_code}`;
  if (m.kind === 'IN' && m.detail === 'late') return `ARRIVED LATE → ${m.to_code}`;
  if (m.kind === 'IN') return `IN → ${m.to_code}`;
  if (m.kind === 'OUT') return `OUT ← ${m.from_code}`;
  return `SENT ${m.from_code} → ${m.to_code}`;
}

export function formatDocLabel(m: Pick<MovementRow, 'doc_type' | 'doc_number'>): string | null {
  const t = m.doc_type?.trim();
  const n = m.doc_number?.trim();
  if (!t && !n) return null;
  if (t && n) return `${t} · ${n}`;
  return t || n || null;
}

export function HistoryItem({ item, showProduct = true }: { item: MovementRow; showProduct?: boolean }) {
  const color = kindColor[item.kind];
  const docLabel = formatDocLabel(item);
  const whenIso = item.doc_at ?? item.scanned_at ?? item.created_at;
  const offlineDelayed =
    item.scanned_at && new Date(item.created_at).getTime() - new Date(item.scanned_at).getTime() > 60_000;

  return (
    <View style={[styles.card, { borderLeftWidth: 5, borderLeftColor: color, gap: 6 }]}>
      <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
        <View style={[styles.row, { flex: 1, flexWrap: 'wrap', gap: 6 }]}>
          <Text style={{ color, fontWeight: '800' }}>{describeMove(item)}</Text>
          {docLabel ? (
            <View
              style={{
                backgroundColor: colors.bg,
                borderColor: colors.primary,
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 7,
                paddingVertical: 2,
              }}
            >
              <Text style={{ color: colors.primary, fontWeight: '800', fontSize: fs(11) }}>{docLabel}</Text>
            </View>
          ) : null}
        </View>
        <Text style={{ fontWeight: '800', fontSize: fs(16), color: colors.text }}>
          {item.kind === 'ADJUST' && item.qty_before != null && item.qty_after != null
            ? `${formatQty(item.qty_before)} → ${formatQty(item.qty_after)}`
            : `${item.kind === 'OUT' ? '−' : item.kind === 'IN' ? '+' : ''}${formatQty(item.qty)}`}{' '}
          {item.unit}
        </Text>
      </View>
      {showProduct && <Text style={styles.title}>{item.product_name}</Text>}
      <Text style={styles.muted}>
        {new Date(whenIso).toLocaleString()}
        {offlineDelayed ? ' (offline)' : ''}
        {item.actor_name ? `  ·  ${item.actor_name}` : ''}
      </Text>
      {item.note ? <Text style={{ color: colors.text }}>Note: {item.note}</Text> : null}
    </View>
  );
}
