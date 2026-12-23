import { Modal, Pressable, ScrollView, View } from 'react-native';
import { Button, styles, Text } from '../ui';
import { colors, fs } from '../../lib/theme';

export type ReviewChangeRow = {
  key: string;
  code?: string;
  name: string;
  before: string;
  after: string;
  badges?: string[];
};

export function ReviewChangesModal({
  visible,
  title,
  subtitle,
  rows,
  busy,
  error,
  confirmLabel,
  onCancel,
  onConfirm,
}: {
  visible: boolean;
  title: string;
  subtitle?: string;
  rows: ReviewChangeRow[];
  busy?: boolean;
  error?: string | null;
  confirmLabel?: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel}>
      <Pressable
        onPress={busy ? undefined : onCancel}
        style={{
          flex: 1,
          backgroundColor: 'rgba(15, 23, 42, 0.55)',
          justifyContent: 'center',
          alignItems: 'center',
          padding: 20,
        }}
      >
        <Pressable
          onPress={(e) => e.stopPropagation()}
          style={{
            width: '100%',
            maxWidth: 960,
            maxHeight: '85%',
            backgroundColor: colors.card,
            borderRadius: 14,
            borderWidth: 1,
            borderColor: colors.border,
            padding: 18,
            gap: 12,
          }}
        >
          <View style={[styles.row, { justifyContent: 'space-between', alignItems: 'center' }]}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: fs(18), fontWeight: '800', color: colors.text }}>{title}</Text>
              {!!subtitle && <Text style={styles.muted}>{subtitle}</Text>}
            </View>
            <Text
              style={{
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 999,
                backgroundColor: colors.bg,
                color: colors.primary,
                fontWeight: '800',
              }}
            >
              {rows.length} change{rows.length === 1 ? '' : 's'}
            </Text>
          </View>

          {!!error && (
            <View
              style={{
                backgroundColor: '#FEE2E2',
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.out,
                padding: 10,
              }}
            >
              <Text style={{ color: colors.out, fontWeight: '700' }}>{error}</Text>
            </View>
          )}

          <View
            style={{
              flexDirection: 'row',
              paddingVertical: 8,
              paddingHorizontal: 10,
              backgroundColor: colors.bg,
              borderRadius: 8,
              gap: 12,
            }}
          >
            <Text style={[styles.label, { flex: 1.3 }]}>Item / Entry</Text>
            <Text style={[styles.label, { flex: 1 }]}>Before</Text>
            <Text style={[styles.label, { flex: 1 }]}>After</Text>
          </View>

          <ScrollView style={{ maxHeight: 420 }} contentContainerStyle={{ gap: 6 }}>
            {rows.map((r) => (
              <View
                key={r.key}
                style={{
                  flexDirection: 'row',
                  gap: 12,
                  paddingVertical: 9,
                  paddingHorizontal: 10,
                  borderBottomWidth: 1,
                  borderBottomColor: colors.border,
                  alignItems: 'flex-start',
                }}
              >
                <View style={{ flex: 1.3, gap: 3 }}>
                  <Text style={{ color: colors.text, fontWeight: '700' }}>{r.name}</Text>
                  <View style={[styles.row, { flexWrap: 'wrap', gap: 4 }]}>
                    {!!r.code && (
                      <Text style={{ color: colors.muted, fontSize: fs(12) }}>{r.code}</Text>
                    )}
                    {(r.badges ?? []).map((b) => (
                      <Text
                        key={b}
                        style={{
                          fontSize: fs(11),
                          fontWeight: '700',
                          color: colors.primary,
                          backgroundColor: colors.bg,
                          paddingHorizontal: 6,
                          paddingVertical: 2,
                          borderRadius: 6,
                        }}
                      >
                        {b}
                      </Text>
                    ))}
                  </View>
                </View>
                <Text style={{ flex: 1, color: colors.muted, fontSize: fs(13) }}>{r.before || '—'}</Text>
                <Text style={{ flex: 1, color: colors.in, fontWeight: '700', fontSize: fs(13) }}>{r.after || '—'}</Text>
              </View>
            ))}
          </ScrollView>

          <View style={[styles.row, { justifyContent: 'flex-end', paddingTop: 4 }]}>
            <Button
              title="Cancel"
              variant="outline"
              color={colors.muted}
              disabled={busy}
              onPress={onCancel}
            />
            <Button
              title={confirmLabel ?? `Confirm & Save ${rows.length} Change${rows.length === 1 ? '' : 's'}`}
              loading={busy}
              disabled={rows.length === 0}
              onPress={onConfirm}
            />
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}
