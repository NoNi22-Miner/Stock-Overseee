import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Platform, Switch, useWindowDimensions, View } from 'react-native';
import { DefaultGradePicker } from '../../components/DefaultGradePicker';
import { KeyboardScrollView } from '../../components/KeyboardView';
import { PlanCard } from '../../components/PlanCard';
import { Button, Card, Chip, Field, styles, Text } from '../../components/ui';
import {
  addLocation,
  getMyTeam,
  listLocations,
  manageUser,
  openShortageCount,
  renameTeam,
  setDefaultGrade,
  setLocationActive,
  setNotifyChanges,
  updateLocation,
} from '../../lib/api';
import { useAuth, useRole } from '../../lib/auth';
import { useQueue } from '../../lib/offline';
import { useRecognition } from '../../lib/recognition';
import { can, isDesktopWeb, ROLE_LABEL } from '../../lib/roles';
import { supabase } from '../../lib/supabase';
import { colors, fs } from '../../lib/theme';
import type { Location, LocationKind, Team } from '../../lib/types';

const KINDS: { kind: LocationKind; label: string }[] = [
  { kind: 'warehouse', label: 'Warehouse' },
  { kind: 'store', label: 'Store' },
  { kind: 'other', label: 'Other' },
];

export default function MoreScreen() {
  const { profile, signOut, reloadProfile, plan } = useAuth();
  const { width } = useWindowDimensions();
  const queue = useQueue();
  const [notifyChanges, setNotifyChangesState] = useState(profile?.notify_changes ?? true);
  const role = useRole();
  const manage = can.manageLocations(role);
  const isLeader = can.manageUsers(role);
  const showDesktopEditor = isDesktopWeb(Platform.OS, width) && can.webEditor(role, profile?.can_web_editor);
  const recognition = useRecognition();

  const [team, setTeam] = useState<Team | null>(null);
  const [teamName, setTeamName] = useState('');
  const [locations, setLocations] = useState<Location[]>([]);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<LocationKind>('store');
  const [busy, setBusy] = useState<string | null>(null);
  const [editingLocId, setEditingLocId] = useState<string | null>(null);
  const [locEditName, setLocEditName] = useState('');
  const [locEditKind, setLocEditKind] = useState<LocationKind>('warehouse');
  const [locEditAliases, setLocEditAliases] = useState('');
  const [confirmName, setConfirmName] = useState('');
  const [showDelete, setShowDelete] = useState(false);
  const [openShortages, setOpenShortages] = useState(0);

  const load = useCallback(() => {
    listLocations(true)
      .then(setLocations)
      .catch((e) => Alert.alert('Error', e.message));
    getMyTeam()
      .then((t) => {
        setTeam(t);
        setTeamName(t?.name ?? '');
      })
      .catch(() => {});
    openShortageCount().then(setOpenShortages).catch(() => {});
  }, []);

  useFocusEffect(load);

  async function add() {
    setBusy('add');
    try {
      await addLocation({ code, name, kind });
      setCode('');
      setName('');
      load();
      reloadProfile();
    } catch (e) {
      const msg = (e as Error).message;
      Alert.alert('Could not add location', /duplicate|unique/i.test(msg) ? 'That code is already used.' : msg);
    } finally {
      setBusy(null);
    }
  }

  async function toggle(l: Location) {
    try {
      await setLocationActive(l.id, !l.is_active);
      load();
      reloadProfile();
    } catch (e) {
      Alert.alert('Error', (e as Error).message);
    }
  }

  function startLocationEdit(l: Location) {
    setEditingLocId(l.id);
    setLocEditName(l.name);
    setLocEditKind(l.kind);
    setLocEditAliases((l.aliases ?? []).join(', '));
  }

  async function saveLocationEdit(l: Location) {
    if (!locEditName.trim()) {
      Alert.alert('Name required', 'Enter a location name.');
      return;
    }
    setBusy(`loc:${l.id}`);
    try {
      const aliases = locEditAliases
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean);
      await updateLocation(l.id, {
        name: locEditName.trim(),
        kind: locEditKind,
        aliases,
      });
      setEditingLocId(null);
      load();
      reloadProfile();
    } catch (e) {
      Alert.alert('Could not update location', (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function saveTeamName() {
    if (!team) return;
    setBusy('team');
    try {
      await renameTeam(team.id, teamName);
      load();
    } catch (e) {
      Alert.alert('Could not rename team', (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function deleteTeam() {
    setBusy('delete');
    try {
      await manageUser({ action: 'delete_team', confirm_name: confirmName.trim() });
      // The account no longer exists; clear the local session.
      await supabase.auth.signOut({ scope: 'local' });
    } catch (e) {
      Alert.alert('Could not delete', (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const validCode = /^[A-Z0-9_-]{1,12}$/.test(code.trim().toUpperCase());

  return (
    <KeyboardScrollView style={styles.screen} contentContainerStyle={styles.pad}>
      <Text style={styles.title}>Plan</Text>
      <PlanCard />

      <Text style={[styles.title, { marginTop: 12 }]}>Team</Text>
      <Card style={{ gap: 10 }}>
        {isLeader ? (
          <>
            <Field label="Team name" value={teamName} onChangeText={setTeamName} maxLength={60} />
            {teamName.trim() !== (team?.name ?? '') && (
              <Button
                title="Save team name"
                onPress={saveTeamName}
                loading={busy === 'team'}
                disabled={!teamName.trim() || !!busy}
              />
            )}
          </>
        ) : (
          <Text style={styles.title}>{team?.name ?? '…'}</Text>
        )}
        {isLeader && (
          <Button
            title="Theme & layout (logo, colors, menu)"
            variant="outline"
            onPress={() => router.push('/branding')}
          />
        )}
        <Button
          title="Batch Paper Entry (Web Data Grid)"
          variant="outline"
          onPress={() => router.push('/paper-entry')}
        />
        {showDesktopEditor && (
          <Button
            title="Desktop Bulk Editor & Weights (PC Web)"
            onPress={() => router.push('/web-editor')}
          />
        )}
        <Button
          title="Customer List (OverCam + OverSee)"
          variant="outline"
          onPress={() => router.push('/customers')}
        />
        <Button
          title="Daily Journal & Drive Photos"
          variant="outline"
          onPress={() => router.push('/journal')}
        />
        <Button
          title="Import & Export Data (CSO)"
          variant="outline"
          onPress={() => router.push('/export')}
        />
        <Button
          title="Recognition & Document Types"
          variant="outline"
          onPress={() => router.push('/recognition')}
        />
        <DefaultGradePicker
          terms={recognition.data.terms}
          configuredId={recognition.data.defaultGradeId}
          disabled={!can.manageProducts(role)}
          onPick={async (gradeId) => {
            try {
              await setDefaultGrade(gradeId);
              await recognition.reload();
            } catch (e) {
              Alert.alert('Could not save the standard grade', (e as Error).message);
            }
          }}
        />
      </Card>

      <Text style={[styles.title, { marginTop: 12 }]}>Locations</Text>
      {locations.map((l) => {
        const isEditing = editingLocId === l.id;
        return (
          <Card key={l.id} style={{ gap: 10 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Text style={styles.title}>
                  {l.code} <Text style={styles.muted}>· {l.kind}</Text>
                </Text>
                <Text style={styles.muted}>{l.name}</Text>
                {!!l.aliases?.length && (
                  <Text style={styles.muted}>Aliases: {l.aliases.join(', ')}</Text>
                )}
                {plan.locked_locations.includes(l.id) && (
                  <Text style={{ color: colors.warn, fontWeight: '700', fontSize: fs(12) }}>
                    🔒 LOCKED: view only until Pro is renewed
                  </Text>
                )}
              </View>
              {manage && (
                <Chip
                  label={isEditing ? 'Close' : 'Edit'}
                  active={isEditing}
                  onPress={() => (isEditing ? setEditingLocId(null) : startLocationEdit(l))}
                />
              )}
              <Switch value={l.is_active} onValueChange={() => toggle(l)} disabled={!manage} />
            </View>
            {isEditing && manage && (
              <View style={{ gap: 8, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 10 }}>
                <Field
                  label="Location name"
                  value={locEditName}
                  onChangeText={setLocEditName}
                  placeholder="e.g. Gudang Utama"
                />
                <View style={styles.chipRow}>
                  {KINDS.map((k) => (
                    <Chip
                      key={k.kind}
                      label={k.label}
                      active={locEditKind === k.kind}
                      onPress={() => setLocEditKind(k.kind)}
                    />
                  ))}
                </View>
                <Field
                  label="Paper aliases (comma separated, optional)"
                  value={locEditAliases}
                  onChangeText={setLocEditAliases}
                  placeholder="e.g. WRH, GUDANG 1"
                />
                <View style={styles.row}>
                  <Button
                    title="Save Location"
                    style={{ flex: 1 }}
                    loading={busy === `loc:${l.id}`}
                    disabled={!locEditName.trim() || !!busy}
                    onPress={() => saveLocationEdit(l)}
                  />
                  <Button
                    title="Cancel"
                    variant="outline"
                    color={colors.muted}
                    style={{ flex: 1 }}
                    onPress={() => setEditingLocId(null)}
                  />
                </View>
              </View>
            )}
          </Card>
        );
      })}

      {manage && plan.locations >= plan.max_locations && (
        <Card style={{ gap: 8 }}>
          <Text style={{ color: colors.text }}>
            The Free plan has 1 location. Pro gives you as many as you need (WRH, TOKO, …).
          </Text>
          <Button title="See plans" onPress={() => router.push('/plans')} />
        </Card>
      )}
      {manage && plan.locations < plan.max_locations && (
        <Card style={{ gap: 10 }}>
          <Text style={styles.title}>Add location</Text>
          <Field
            label="Code (short, e.g. TOKO2)"
            value={code}
            onChangeText={(t) => setCode(t.toUpperCase())}
            autoCapitalize="characters"
            maxLength={12}
          />
          <Field label="Name" value={name} onChangeText={setName} placeholder="e.g. Toko Cabang 2" />
          <View style={styles.chipRow}>
            {KINDS.map((k) => (
              <Chip key={k.kind} label={k.label} active={kind === k.kind} onPress={() => setKind(k.kind)} />
            ))}
          </View>
          <Button
            title="Add location"
            onPress={add}
            loading={busy === 'add'}
            disabled={!validCode || !name.trim() || !!busy}
          />
        </Card>
      )}

      <Text style={[styles.title, { marginTop: 12 }]}>Account</Text>
      <Card>
        <Text style={styles.title}>{profile?.display_name || profile?.user_code || 'Team Leader'}</Text>
        <Text style={styles.muted}>
          {profile?.user_code
            ? `UserID: ${profile.user_code}${profile.username ? `  ·  Username: ${profile.username}` : ''}`
            : 'Signs in with email'}
          {role ? `  ·  ${ROLE_LABEL[role]}` : ''}
        </Text>
        <Button
          title={openShortages > 0 ? `Consolidation (${openShortages} missing)` : 'Consolidation / Missing Qty'}
          variant="outline"
          color={openShortages > 0 ? colors.out : undefined}
          onPress={() => router.push('/shortages')}
        />
        <Button title="Text size" variant="outline" onPress={() => router.push('/display')} />
        {can.manageUsers(role) && (
          <Button title="Device Controller" variant="outline" onPress={() => router.push('/devices')} />
        )}
        <Button
          title="Sign out"
          variant="outline"
          color={colors.out}
          onPress={() => {
            const waiting = queue.filter((q) => q.status === 'pending').length;
            if (!waiting) return signOut();
            Alert.alert(
              `${waiting} scan${waiting > 1 ? 's' : ''} not synced yet`,
              'They stay on this phone and are sent the next time you sign in here.',
              [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Sign out', style: 'destructive', onPress: signOut },
              ],
            );
          }}
        />
      </Card>

      <Text style={[styles.title, { marginTop: 12 }]}>Notifications</Text>
      <Card style={{ gap: 6 }}>
        <View style={[styles.row, { justifyContent: 'space-between' }]}>
          <View style={{ flex: 1 }}>
            <Text style={{ color: colors.text, fontSize: fs(16) }}>Every stock change</Text>
            <Text style={styles.muted}>
              In / Out / count at my locations. Transfers and low stock are always notified.
            </Text>
          </View>
          <Switch
            value={notifyChanges}
            onValueChange={(on) => {
              setNotifyChangesState(on);
              setNotifyChanges(on).then(reloadProfile, (e) => {
                setNotifyChangesState(!on);
                Alert.alert('Could not save', e.message);
              });
            }}
          />
        </View>
      </Card>

      {isLeader && (
        <Card style={{ gap: 10, marginTop: 12, borderColor: colors.out }}>
          <Text style={[styles.title, { color: colors.out }]}>Delete team & account</Text>
          {!showDelete ? (
            <Button title="Delete team…" variant="outline" color={colors.out} onPress={() => setShowDelete(true)} />
          ) : (
            <>
              <Text style={{ color: colors.text }}>
                This permanently deletes your account, every member account, and all products, stock and history of this
                team. It cannot be undone.
              </Text>
              <Field
                label={`Type the team name (${team?.name ?? ''}) to confirm`}
                value={confirmName}
                onChangeText={setConfirmName}
                autoCapitalize="none"
              />
              <Button
                title="Delete everything"
                color={colors.out}
                onPress={deleteTeam}
                loading={busy === 'delete'}
                disabled={confirmName.trim() !== team?.name || !!busy}
              />
              <Button title="Cancel" variant="outline" color={colors.muted} onPress={() => setShowDelete(false)} />
            </>
          )}
        </Card>
      )}
    </KeyboardScrollView>
  );
}
