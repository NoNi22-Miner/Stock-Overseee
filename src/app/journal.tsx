import { File, Paths } from 'expo-file-system';
import { useFocusEffect } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { useCallback, useMemo, useState } from 'react';
import {
  Alert,
  Linking,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  TextInput,
  View,
} from 'react-native';
import { ProofPhotoPicker, type ProofPhotoDraft } from '../components/ProofPhotoPicker';
import { KeyboardScrollView } from '../components/KeyboardView';
import { Button, Card, Chip, Empty, Field, styles, Text } from '../components/ui';
import { listAllDailyJournal, listLocations } from '../lib/api';
import { useAuth, useLocationAccess } from '../lib/auth';
import { buildCsv, formatLocalDate, localDateRangeToIso } from '../lib/docTime';
import { submitProofPhoto, syncDriveQueue, useDriveQueue } from '../lib/driveSync';
import { formatPhotoCode } from '../lib/journalCode';
import { buildDailyJournalCsv, buildDailyJournalTable, formatCustomerContainer } from '../lib/journalExport';
import { allocateStockJournalCode } from '../lib/journalSeq';
import { extractWebNoteKind, hasWebNote, stripWebNote } from '../lib/webNote';
import { colors, fs, kindColor } from '../lib/theme';
import type { DailyJournalRow, Location } from '../lib/types';
import { writeXlsx } from '../lib/xlsx';

type DatePreset = 'today' | '7d' | '30d' | 'custom';
type DirectionFilter = 'ALL' | 'IN' | 'OUT' | 'TRANSFER' | 'ADJUST' | 'JOURNAL';
type StatusFilter = 'ALL' | 'pending' | 'finished';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const CSV_MIME = 'text/csv';

function daysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return formatLocalDate(d);
}

function fmtClock(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtNum(n: number | null | undefined): string {
  if (n == null || Number.isNaN(Number(n))) return '0';
  const v = Number(n);
  return Number.isInteger(v) ? String(v) : v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

async function deliverFile(filename: string, bytes: Uint8Array, mimeType: string, dialogTitle: string) {
  if (Platform.OS === 'web') {
    const blob = new Blob([bytes as BlobPart], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return;
  }
  const file = new File(Paths.cache, filename);
  file.create({ overwrite: true });
  await file.write(bytes);
  await Sharing.shareAsync(file.uri, { mimeType, dialogTitle });
}

function directionColor(dir: DailyJournalRow['direction']): string {
  if (dir === 'JOURNAL') return '#7C3AED';
  return kindColor[dir];
}

export default function DailyJournalScreen() {
  const { profile } = useAuth();
  const canUseLoc = useLocationAccess();
  const driveQueue = useDriveQueue();

  const [preset, setPreset] = useState<DatePreset>('today');
  const [fromDate, setFromDate] = useState(() => formatLocalDate());
  const [toDate, setToDate] = useState(() => formatLocalDate());
  const [locationId, setLocationId] = useState<string | null>(null);
  const [direction, setDirection] = useState<DirectionFilter>('ALL');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [search, setSearch] = useState('');

  const [locations, setLocations] = useState<Location[]>([]);
  const [rows, setRows] = useState<DailyJournalRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyExport, setBusyExport] = useState<'xlsx' | 'csv' | 'sync' | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Standalone Journal Proof / Note Composer
  const [showNoteComposer, setShowNoteComposer] = useState(false);
  const [noteLocId, setNoteLocId] = useState<string | null>(null);
  const [noteCustomer, setNoteCustomer] = useState('');
  const [noteContainer, setNoteContainer] = useState('');
  const [noteText, setNoteText] = useState('');
  const [notePhotos, setNotePhotos] = useState<ProofPhotoDraft[]>([]);
  const [savingNote, setSavingNote] = useState(false);

  const bounds = useMemo(() => localDateRangeToIso(fromDate, toDate), [fromDate, toDate]);

  const load = useCallback(async () => {
    if (bounds.error) {
      setError(bounds.error);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [locs, dj] = await Promise.all([
        listLocations(true),
        listAllDailyJournal({
          locationId,
          direction: direction === 'ALL' ? null : direction,
          status: statusFilter === 'ALL' ? null : statusFilter,
          fromIso: bounds.fromIso,
          toIso: bounds.toIso,
        }),
      ]);
      const accessible = locs.filter((l) => canUseLoc(l.id));
      setLocations(accessible);
      if (!noteLocId && accessible.length > 0) setNoteLocId(accessible[0].id);
      setRows(dj);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [bounds.fromIso, bounds.toIso, bounds.error, locationId, direction, statusFilter, canUseLoc, noteLocId]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  function choosePreset(p: DatePreset) {
    setPreset(p);
    const today = formatLocalDate();
    if (p === 'today') {
      setFromDate(today);
      setToDate(today);
    } else if (p === '7d') {
      setFromDate(daysAgo(7));
      setToDate(today);
    } else if (p === '30d') {
      setFromDate(daysAgo(30));
      setToDate(today);
    }
  }

  const visibleRows = useMemo(() => {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return rows;
    return rows.filter((r) => {
      const photoTokens = r.drive_photos?.map((p) => p.photo_code ?? '').join(' ') ?? '';
      const hay = [
        r.journal_code ?? '',
        r.photo_code ?? '',
        photoTokens,
        r.customer_name ?? '',
        r.container_number ?? '',
        r.truck_plate ?? '',
        r.item_name ?? '',
        r.barcode ?? '',
        r.grade_name ?? '',
        r.location_code ?? '',
        r.to_location_code ?? '',
        r.direction,
        r.status,
        r.doc_type ?? '',
        r.doc_number ?? '',
        r.job_ref ?? '',
        r.actor_name ?? '',
        r.note ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [rows, search]);

  const counts = useMemo(() => {
    let pending = 0;
    let inCount = 0;
    let outCount = 0;
    let photoCount = 0;
    for (const r of visibleRows) {
      if (r.status === 'pending') pending++;
      if (r.direction === 'IN') inCount++;
      if (r.direction === 'OUT') outCount++;
      photoCount += r.drive_photos?.length || (r.drive_web_view_link ? 1 : 0);
    }
    return { pending, inCount, outCount, photoCount };
  }, [visibleRows]);

  async function onExport(kind: 'xlsx' | 'csv') {
    if (visibleRows.length === 0) {
      Alert.alert('Nothing to export', 'No Daily Journal entries match your current filter.');
      return;
    }
    setBusyExport(kind);
    try {
      const locTag = locationId ? `-${locations.find((l) => l.id === locationId)?.code ?? 'LOC'}` : '';
      const fname = `Daily-Journal${locTag}-${fromDate || formatLocalDate()}.${kind}`;
      if (kind === 'xlsx') {
        const bytes = writeXlsx(buildDailyJournalTable(visibleRows), 'Daily Journal');
        await deliverFile(fname, bytes, XLSX_MIME, 'Export Daily Journal Excel');
      } else {
        const csvStr = buildDailyJournalCsv(visibleRows);
        const bytes = buildCsv(
          csvStr
            .split(/\r?\n/)
            .map((line) => line.split(',')),
        );
        // Use UTF-8 encoder via TextEncoder cleanly while preserving BOM from buildCsv or directly encoding csvStr
        const encoded = new TextEncoder().encode('\uFEFF' + csvStr);
        await deliverFile(fname, encoded.length ? encoded : bytes, CSV_MIME, 'Export Daily Journal CSV');
      }
    } catch (e) {
      Alert.alert('Export failed', (e as Error).message);
    } finally {
      setBusyExport(null);
    }
  }

  async function onSyncQueuedDrive() {
    setBusyExport('sync');
    try {
      const res = await syncDriveQueue(true);
      await load();
      Alert.alert(
        'Drive Sync Complete',
        `Uploaded ${res.uploaded} photo(s). ${res.remaining} remaining in queue.`,
      );
    } catch (e) {
      Alert.alert('Drive Sync', (e as Error).message);
    } finally {
      setBusyExport(null);
    }
  }

  async function onSaveJournalNote() {
    if (!notePhotos.length) {
      Alert.alert('Attach Photo', 'Select or capture at least 1 proof photo for this Journal entry.');
      return;
    }
    if (!profile?.id) return;
    setSavingNote(true);
    try {
      const alloc = await allocateStockJournalCode({
        userId: profile.id,
        profile,
        date: new Date().toISOString(),
      });
      const results: string[] = [];
      for (let i = 0; i < notePhotos.length; i++) {
        const p = notePhotos[i];
        const photoCode = formatPhotoCode(alloc.journalCode, i + 1);
        const up = await submitProofPhoto({
          uri: p.uri,
          locationId: noteLocId,
          journalCode: alloc.journalCode,
          photoCode,
          index: i + 1,
          category: 'journal',
          direction: 'JOURNAL',
          phase: 'note',
          customerName: noteCustomer.trim() || null,
          containerNumber: noteContainer.trim() || null,
          itemName: noteText.trim() ? noteText.trim().slice(0, 48) : 'Journal Proof',
          capturedAt: p.capturedAt,
          note: noteText.trim() || null,
        });
        results.push(`${photoCode}: ${up.status}`);
      }
      setNoteCustomer('');
      setNoteContainer('');
      setNoteText('');
      setNotePhotos([]);
      setShowNoteComposer(false);
      await load();
      Alert.alert(`Saved ${alloc.journalCode}`, results.join('\n'));
    } catch (e) {
      Alert.alert('Could not save journal photo', (e as Error).message);
    } finally {
      setSavingNote(false);
    }
  }

  return (
    <KeyboardScrollView
      style={styles.screen}
      contentContainerStyle={[styles.pad, { paddingBottom: 40 }]}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
    >
      {/* Search + 1-Tap Excel / CSV Export */}
      <Card style={{ gap: 10 }}>
        <View style={styles.row}>
          <TextInput
            style={[styles.input, { flex: 1 }]}
            placeholder="Search DJ code, P01 token, customer, container, item, staff, WEB…"
            placeholderTextColor={colors.muted}
            value={search}
            onChangeText={setSearch}
            autoCapitalize="none"
          />
        </View>
        <View style={styles.row}>
          <Button
            title="Export Excel (.xlsx)"
            style={{ flex: 1 }}
            color={colors.in}
            loading={busyExport === 'xlsx'}
            disabled={loading || !!busyExport}
            onPress={() => onExport('xlsx')}
          />
          <Button
            title="CSV"
            variant="outline"
            loading={busyExport === 'csv'}
            disabled={loading || !!busyExport}
            onPress={() => onExport('csv')}
          />
          {Platform.OS !== 'web' && (
            <Button
              title={showNoteComposer ? 'Close' : '+ Journal'}
              variant="outline"
              onPress={() => setShowNoteComposer((v) => !v)}
            />
          )}
        </View>

        {Platform.OS === 'web' && (
          <Text style={{ color: colors.primary, fontWeight: '600', fontSize: fs(12) }}>
            Live Web View · Shows all paper entries &amp; mobile Drive proof links (uploading proof photos is mobile-only).
          </Text>
        )}

        {/* Date Filter */}
        <View style={styles.chipRow}>
          <Chip label="Today" active={preset === 'today'} onPress={() => choosePreset('today')} />
          <Chip label="7 Days" active={preset === '7d'} onPress={() => choosePreset('7d')} />
          <Chip label="30 Days" active={preset === '30d'} onPress={() => choosePreset('30d')} />
        </View>
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Field
              label="From"
              value={fromDate}
              onChangeText={(v) => {
                setPreset('custom');
                setFromDate(v);
              }}
              placeholder="YYYY-MM-DD"
              autoCapitalize="none"
            />
          </View>
          <View style={{ flex: 1 }}>
            <Field
              label="To"
              value={toDate}
              onChangeText={(v) => {
                setPreset('custom');
                setToDate(v);
              }}
              placeholder="YYYY-MM-DD"
              autoCapitalize="none"
            />
          </View>
        </View>

        {/* Location & Direction & Status Chips */}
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
          {(['ALL', 'IN', 'OUT', 'TRANSFER', 'ADJUST', 'JOURNAL'] as DirectionFilter[]).map((d) => (
            <Chip
              key={d}
              label={d}
              color={d === 'ALL' ? colors.primary : directionColor(d)}
              active={direction === d}
              onPress={() => setDirection(d)}
            />
          ))}
        </ScrollView>

        <View style={styles.chipRow}>
          <Chip label="All Status" active={statusFilter === 'ALL'} onPress={() => setStatusFilter('ALL')} />
          <Chip
            label="Pending"
            color={colors.warn}
            active={statusFilter === 'pending'}
            onPress={() => setStatusFilter('pending')}
          />
          <Chip
            label="Finished"
            color={colors.in}
            active={statusFilter === 'finished'}
            onPress={() => setStatusFilter('finished')}
          />
        </View>
      </Card>

      {/* Queued Local Proof Photos Banner (mobile only) */}
      {Platform.OS !== 'web' && driveQueue.length > 0 && (
        <Card style={{ borderColor: colors.warn, backgroundColor: '#FFFBEB', gap: 8 }}>
          <Text style={{ color: '#92400E', fontWeight: '800' }}>
            ☁️ {driveQueue.length} local proof photo(s) queued for Owner Google Drive
          </Text>
          <Button
            title="Retry Drive Upload Now"
            color={colors.warn}
            loading={busyExport === 'sync'}
            disabled={!!busyExport}
            onPress={onSyncQueuedDrive}
          />
        </Card>
      )}

      {/* Standalone Journal Attachment Composer (mobile only — Live Web has no proof photo capture/upload) */}
      {Platform.OS !== 'web' && showNoteComposer && (
        <Card style={{ gap: 10, borderColor: '#7C3AED', borderWidth: 1.5 }}>
          <Text style={[styles.title, { color: '#6D28D9' }]}>New Standalone Journal Proof</Text>
          <Text style={styles.muted}>
            Routed automatically to Owner Google Drive /Journal/ with Staff-ID searchable code.
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            {locations.map((l) => (
              <Chip
                key={l.id}
                label={l.code}
                active={noteLocId === l.id}
                onPress={() => setNoteLocId(l.id)}
              />
            ))}
          </ScrollView>
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              <Field
                label="Customer / Party (optional)"
                value={noteCustomer}
                onChangeText={setNoteCustomer}
                placeholder="e.g. PT Maju"
              />
            </View>
            <View style={{ flex: 1 }}>
              <Field
                label="Container No. (optional)"
                value={noteContainer}
                onChangeText={setNoteContainer}
                autoCapitalize="characters"
                placeholder="MSKU1234567"
              />
            </View>
          </View>
          <Field
            label="Journal Remark / Note"
            value={noteText}
            onChangeText={setNoteText}
            placeholder="Gate check, damage note, empty container check…"
          />
          <ProofPhotoPicker
            photos={notePhotos}
            onChange={setNotePhotos}
            title="Journal Photos"
            subtitle="Routed to <Root>/YYYY-MM/YYYY-MM-DD/Journal/"
          />
          <Button
            title="Save Journal Entry & Upload"
            color="#7C3AED"
            loading={savingNote}
            disabled={savingNote || !notePhotos.length}
            onPress={onSaveJournalNote}
          />
        </Card>
      )}

      {/* Summary Strip */}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <StatBadge label="Rows" val={String(visibleRows.length)} />
        <StatBadge label="Pending" val={String(counts.pending)} warn={counts.pending > 0} />
        <StatBadge label="IN" val={String(counts.inCount)} />
        <StatBadge label="OUT" val={String(counts.outCount)} />
        <StatBadge label="Photos" val={String(counts.photoCount)} />
      </View>

      {error && <Text style={{ color: colors.out }}>{error}</Text>}

      {visibleRows.length === 0 ? (
        loading ? null : <Empty text="No Daily Journal entries match this filter." />
      ) : (
        visibleRows.map((r) => {
          const dirColor = directionColor(r.direction);
          const party = formatCustomerContainer(r.customer_name, r.container_number);
          const tStart = fmtClock(r.started_at || r.journal_at);
          const tEnd = r.status === 'pending' ? 'Pending' : fmtClock(r.finished_at) || tStart;
          const locText =
            r.to_location_code && r.to_location_code !== r.location_code
              ? `${r.location_code || '?'} → ${r.to_location_code}`
              : r.location_code || '';
          const updatedViaWeb = hasWebNote(r.note);
          const webKind =
            extractWebNoteKind(r.note) ??
            (r.direction === 'IN' ? 'INPUT' : r.direction === 'OUT' ? 'OUTPUT' : r.direction);
          const cleanNote = stripWebNote(r.note);
          const photos = (r.drive_photos ?? []).filter((p) => p.drive_web_view_link || p.photo_code);

          return (
            <Card key={r.row_uid} style={{ borderLeftWidth: 5, borderLeftColor: dirColor, gap: 6 }}>
              <View style={[styles.row, { justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }]}>
                <View style={[styles.row, { flexWrap: 'wrap', gap: 6 }]}>
                  <View style={[pill, { borderColor: dirColor }]}>
                    <Text style={{ color: dirColor, fontWeight: '800', fontSize: fs(11) }}>{r.direction}</Text>
                  </View>
                  <View
                    style={[
                      pill,
                      {
                        borderColor: r.status === 'pending' ? colors.warn : colors.in,
                        backgroundColor: r.status === 'pending' ? '#FFFBEB' : '#F0FDF4',
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: r.status === 'pending' ? '#B45309' : '#15803D',
                        fontWeight: '800',
                        fontSize: fs(11),
                      }}
                    >
                      {r.status === 'pending' ? '⏳ PENDING' : '🔒 FINISHED'}
                    </Text>
                  </View>
                  {r.journal_code ? (
                    <View style={[pill, { borderColor: '#6366F1', backgroundColor: '#EEF2FF' }]}>
                      <Text style={{ color: '#4338CA', fontWeight: '800', fontSize: fs(11) }}>{r.journal_code}</Text>
                    </View>
                  ) : null}
                  {r.photo_code ? (
                    <View style={[pill, { borderColor: '#0284C7', backgroundColor: '#E0F2FE' }]}>
                      <Text style={{ color: '#0369A1', fontWeight: '800', fontSize: fs(11) }}>{r.photo_code}</Text>
                    </View>
                  ) : null}
                  {updatedViaWeb ? (
                    <View style={[pill, { borderColor: '#60A5FA', backgroundColor: '#EFF6FF' }]}>
                      <Text style={{ color: '#1D4ED8', fontWeight: '700', fontSize: fs(10) }}>
                        Updated with WEB · {webKind}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <Text style={{ fontWeight: '800', fontSize: fs(15), color: colors.text }}>
                  {r.qty > 0 ? `${fmtNum(r.qty)} ${r.unit}` : r.doc_type ?? ''}
                </Text>
              </View>

              <Text style={styles.title}>{r.item_name}</Text>

              {!!(party || r.truck_plate) && (
                <Text style={{ color: colors.text, fontWeight: '700', fontSize: fs(13) }}>
                  {party}
                  {r.truck_plate ? ` (${r.truck_plate})` : ''}
                </Text>
              )}

              <Text style={styles.muted}>
                {formatLocalDate(new Date(r.journal_at))} · {tStart}–{tEnd}
                {locText ? ` · ${locText}` : ''}
                {r.doc_type || r.doc_number ? ` · ${[r.doc_type, r.doc_number].filter(Boolean).join(' ')}` : ''}
                {r.actor_name ? ` · ${r.actor_name}` : ''}
              </Text>

              {!!cleanNote && <Text style={{ color: colors.text, fontSize: fs(13) }}>Note: {cleanNote}</Text>}

              {(photos.length > 0 || r.drive_web_view_link || r.drive_folder_url) && (
                <View style={[styles.row, { flexWrap: 'wrap', gap: 6, marginTop: 2 }]}>
                  {photos.map((p, idx) => {
                    const link = p.drive_web_view_link || r.drive_web_view_link || r.drive_folder_url;
                    const label = p.photo_code || `Photo ${idx + 1}`;
                    return (
                      <Pressable
                        key={`${label}-${idx}`}
                        disabled={!link}
                        onPress={() => link && Linking.openURL(link)}
                        style={[
                          pill,
                          {
                            borderColor: link ? colors.primary : colors.border,
                            backgroundColor: link ? '#F0F9FF' : colors.bg,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: link ? colors.primary : colors.muted,
                            fontWeight: '700',
                            fontSize: fs(11),
                          }}
                        >
                          {link ? `☁️ ${label}` : `⏳ ${label} (${p.upload_status})`}
                        </Text>
                      </Pressable>
                    );
                  })}
                  {r.drive_folder_url && (
                    <Pressable
                      onPress={() => Linking.openURL(r.drive_folder_url!)}
                      style={[pill, { borderColor: colors.primary, backgroundColor: colors.bg }]}
                    >
                      <Text style={{ color: colors.primary, fontWeight: '800', fontSize: fs(11) }}>
                        📁 Open Drive Folder
                      </Text>
                    </Pressable>
                  )}
                </View>
              )}
            </Card>
          );
        })
      )}
    </KeyboardScrollView>
  );
}

function StatBadge({ label, val, warn }: { label: string; val: string; warn?: boolean }) {
  return (
    <View
      style={{
        minWidth: 74,
        flexGrow: 1,
        backgroundColor: colors.card,
        borderWidth: 1,
        borderColor: warn ? colors.warn : colors.border,
        borderRadius: 10,
        paddingHorizontal: 10,
        paddingVertical: 8,
      }}
    >
      <Text style={{ fontSize: fs(11), color: colors.muted }}>{label}</Text>
      <Text style={{ fontSize: fs(18), fontWeight: '800', color: warn ? colors.warn : colors.text }}>{val}</Text>
    </View>
  );
}

const pill = {
  borderWidth: 1,
  borderRadius: 6,
  paddingHorizontal: 7,
  paddingVertical: 2,
};
