import { router, useFocusEffect } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { FlatList, RefreshControl, ScrollView, TextInput, View } from 'react-native';
import { HistoryItem } from '../../components/HistoryList';
import { KeyboardView } from '../../components/KeyboardView';
import { Button, Chip, Empty, styles, Text } from '../../components/ui';
import { listHistory, listLocations } from '../../lib/api';
import { useLocationAccess } from '../../lib/auth';
import { useRecognition } from '../../lib/recognition';
import { colors, kindColor } from '../../lib/theme';
import type { Location, MovementKind, MovementRow } from '../../lib/types';

const KINDS: MovementKind[] = ['IN', 'OUT', 'TRANSFER', 'ADJUST'];

export default function HistoryScreen() {
  const canUse = useLocationAccess();
  const { docTypes } = useRecognition();
  const [locations, setLocations] = useState<Location[]>([]);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [kind, setKind] = useState<MovementKind | null>(null);
  const [docType, setDocType] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState<MovementRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const filterDocTypes = useMemo(() => {
    const out = [...docTypes];
    if (!out.includes('OVC')) out.push('OVC');
    return out;
  }, [docTypes]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [locs, hist] = await Promise.all([listLocations(true), listHistory({ locationId, kind, docType })]);
      setLocations(locs.filter((l) => canUse(l.id)));
      setRows(hist);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [locationId, kind, docType, canUse]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const visibleRows = useMemo(() => {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return rows;
    return rows.filter((m) => {
      const hay = [
        m.product_name,
        m.barcode,
        m.doc_type ?? '',
        m.doc_number ?? '',
        m.journal_code ?? '',
        m.container_number ?? '',
        m.customer_name ?? '',
        m.note ?? '',
        m.actor_name ?? '',
        m.from_code ?? '',
        m.to_code ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [rows, search]);

  return (
    <KeyboardView style={styles.screen}>
      <View style={[styles.pad, { paddingBottom: 6, gap: 8 }]}>
        <View style={styles.row}>
          <TextInput
            style={[styles.input, { flex: 1 }]}
            placeholder="Search DO / DJ / container / item…"
            placeholderTextColor={colors.muted}
            value={search}
            onChangeText={setSearch}
          />
          <Button title="Journal" variant="outline" onPress={() => router.push('/journal')} />
          <Button title="CSO" variant="outline" onPress={() => router.push('/export')} />
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          <Chip label="All Loc" active={!locationId} onPress={() => setLocationId(null)} />
          {locations.map((l) => (
            <Chip
              key={l.id}
              label={l.code}
              active={locationId === l.id}
              onPress={() => setLocationId(locationId === l.id ? null : l.id)}
            />
          ))}
        </ScrollView>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          {KINDS.map((k) => (
            <Chip
              key={k}
              label={k}
              color={kindColor[k]}
              active={kind === k}
              onPress={() => setKind(kind === k ? null : k)}
            />
          ))}
          {filterDocTypes.map((dt) => (
            <Chip
              key={dt}
              label={dt}
              color={colors.primary}
              active={docType === dt}
              onPress={() => setDocType(docType === dt ? null : dt)}
            />
          ))}
        </ScrollView>
        {error && <Text style={{ color: colors.out }}>{error}</Text>}
      </View>
      <FlatList
        data={visibleRows}
        keyExtractor={(m) => String(m.id)}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 16, paddingTop: 6, paddingBottom: 32, gap: 8 }}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
        ListEmptyComponent={loading ? undefined : <Empty text="No movements match this filter." />}
        renderItem={({ item }) => <HistoryItem item={item} />}
      />
    </KeyboardView>
  );
}
