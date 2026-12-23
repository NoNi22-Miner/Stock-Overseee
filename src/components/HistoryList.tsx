import { View } from 'react-native';
import { formatQty } from '../lib/api';
import { extractWebNoteKind, hasWebNote, stripWebNote } from '../lib/webNote';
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
  const updatedViaWeb = hasWebNote(item.note);
  const webKind = extractWebNoteKind(item.note) ?? (item.kind === 'IN' ? 'INPUT' : item.kind === 'OUT' ? 'OUTPUT' : item.kind);
  const cleanNote = stripWebNote(item.note);
  const partyLabel = [
    item.customer_name?.trim(),
    item.container_number?.trim() ? `[${item.container_number.trim()}]` : '',
  ]
    .filter(Boolean)
    .join(' ');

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
          {item.journal_code ? (
            <View
              style={{
                backgroundColor: '#EEF2FF',
                borderColor: '#6366F1',
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 7,
                paddingVertical: 2,
              }}
            >
              <Text style={{ color: '#4338CA', fontWeight: '800', fontSize: fs(11) }}>{item.journal_code}</Text>
            </View>
          ) : null}
          {updatedViaWeb ? (
            <View
              style={{
                backgroundColor: '#EFF6FF',
                borderColor: '#60A5FA',
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 6,
                paddingVertical: 2,
              }}
            >
              <Text style={{ color: '#1D4ED8', fontWeight: '700', fontSize: fs(10) }}>
                Updated with WEB · {webKind}
              </Text>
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
      {!!partyLabel && <Text style={{ color: colors.text, fontWeight: '600', fontSize: fs(13) }}>{partyLabel}</Text>}
      <Text style={styles.muted}>
        {new Date(whenIso).toLocaleString()}
        {offlineDelayed ? ' (offline)' : ''}
        {item.actor_name ? `  ·  ${item.actor_name}` : ''}
      </Text>
      {!!cleanNote && <Text style={{ color: colors.text }}>Note: {cleanNote}</Text>}
    </View>
  );
}
