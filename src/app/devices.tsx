import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Platform, ScrollView, View } from 'react-native';
import { Button, Card, styles, Text } from '../components/ui';
import { useAuth, useRole } from '../lib/auth';
import {
  currentDeviceKey,
  listDevices,
  releaseCameraDevice,
  releaseMemberDevice,
  releaseOwnerDevice,
  revokeDevice,
  type MemberDevice,
} from '../lib/device';
import { can, ROLE_LABEL, type Role } from '../lib/roles';
import { colors } from '../lib/theme';

function when(value: string | null) {
  if (!value) return '—';
  return new Date(value).toLocaleString();
}

function person(d: MemberDevice) {
  const p = Array.isArray(d.profiles) ? d.profiles[0] : d.profiles;
  const role = p?.role && p.role in ROLE_LABEL ? ROLE_LABEL[p.role as Role] : p?.role;
  return {
    name: p?.display_name || p?.user_code || 'Member',
    role: role ?? '',
    bound: p?.bound_device_key ?? null,
    boundCamera: p?.bound_camera_device_key ?? null,
  };
}

/** Team Leader only. Everyone else's devices are hidden by the database as well as by this screen. */
export default function DevicesScreen() {
  const role = useRole();
  const { signOut } = useAuth();
  const allowed = can.manageUsers(role);
  const [rows, setRows] = useState<MemberDevice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const mine = currentDeviceKey();

  const load = useCallback(() => {
    if (!allowed) return;
    listDevices()
      .then(setRows)
      .catch((e) => setError((e as Error).message));
  }, [allowed]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  if (!allowed) {
    return (
      <View style={[styles.screen, styles.pad]}>
        <Text style={styles.title}>Only the Team Leader can open Device Controller.</Text>
      </View>
    );
  }

  const active = rows.filter((d) => !d.revoked_at);
  const revoked = rows.filter((d) => d.revoked_at);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={[styles.pad, { paddingBottom: 40 }]}>
      <Text style={styles.muted}>
        Each account gets 1 bound Stock Overseee phone and 1 bound OverCam phone. PC / Web browser logins do not use a
        phone slot and automatically tag all Web stock changes with &quot;Updated with WEB&quot;.
      </Text>
      <Text style={styles.muted}>
        Place is the city and country of the network address at sign-in. The app does not ask for GPS and does not
        store a precise location.
      </Text>
      {error && <Text style={{ color: colors.out }}>{error}</Text>}
      <Text style={styles.title}>Signed in</Text>
      {active.length === 0 && <Text style={styles.muted}>No devices yet. They appear after the next sign-in.</Text>}
      {active.map((d) => {
        const who = person(d);
        const isOvercam = d.app_kind === 'overcam';
        const isWeb = d.os_name?.toLowerCase() === 'web';
        const here = !isOvercam && !!mine && d.device_key === mine;
        const bound =
          !isWeb &&
          (isOvercam
            ? who.boundCamera != null && who.boundCamera === d.device_key
            : who.bound != null && who.bound === d.device_key);
        const busyKey = isOvercam ? `cam:${d.user_id}` : d.user_id;
        return (
          <Card key={d.id} style={{ gap: 4 }}>
            <Text style={styles.title}>
              {who.name}
              {who.role ? ` · ${who.role}` : ''}
              {isOvercam ? ' · OverCam' : ''}
              {isWeb ? ' · Web (not bound)' : ''}
              {bound ? ' · bound device' : ''}
              {here ? (isWeb ? ' · this browser' : ' · this device') : ''}
            </Text>
            <Text style={{ color: colors.text }}>
              {[d.model, [d.os_name, d.os_version].filter(Boolean).join(' ')].filter(Boolean).join(' · ') ||
                'Unknown device'}
              {d.app_version ? ` · app ${d.app_version}` : ''}
            </Text>
            <Text style={styles.muted}>Signed in {when(d.signed_in_at)}</Text>
            <Text style={styles.muted}>Last active {when(d.last_seen_at)}</Text>
            <Text style={styles.muted}>{d.place ? `Near ${d.place}` : 'Place unknown'}</Text>
            {!!d.ip && <Text style={styles.muted}>Network {d.ip}</Text>}
            {bound && !here && (
              <Button
                title={isOvercam ? 'Release OverCam slot' : 'Release so they can use a new phone'}
                variant="outline"
                color={colors.out}
                loading={busy === busyKey}
                onPress={() => {
                  Alert.alert(
                    isOvercam ? 'Release OverCam slot?' : 'Release this account?',
                    isOvercam
                      ? `${who.name} will be signed out of OverCam only. Stock Oversee stays signed in.`
                      : `${who.name} will be signed out of Stock Oversee. Their next sign-in becomes the bound device.`,
                    [
                      { text: 'Cancel', style: 'cancel' },
                      {
                        text: 'Release',
                        style: 'destructive',
                        onPress: async () => {
                          setBusy(busyKey);
                          try {
                            if (isOvercam) await releaseCameraDevice(d.user_id);
                            else await releaseMemberDevice(d.user_id);
                            load();
                          } catch (e) {
                            Alert.alert('Could not release', (e as Error).message);
                          } finally {
                            setBusy(null);
                          }
                        },
                      },
                    ],
                  );
                }}
              />
            )}
            {!here && !bound && (
              <Button
                title={isWeb ? 'Sign out this Web session' : 'Sign out this device'}
                variant="outline"
                color={colors.out}
                loading={busy === d.id}
                onPress={() => {
                  Alert.alert(
                    isWeb ? 'Sign out this Web session?' : 'Sign out this device?',
                    `${who.name} will need to sign in again${isWeb ? ' in that browser' : ' to use this app'}.`,
                    [
                      { text: 'Cancel', style: 'cancel' },
                      {
                        text: 'Sign out',
                        style: 'destructive',
                        onPress: async () => {
                          setBusy(d.id);
                          try {
                            await revokeDevice(d.id);
                            load();
                          } catch (e) {
                            Alert.alert('Could not sign out', (e as Error).message);
                          } finally {
                            setBusy(null);
                          }
                        },
                      },
                    ],
                  );
                }}
              />
            )}
          </Card>
        );
      })}
      {Platform.OS !== 'web' && hereIsBound(active, mine) && (
        <Button
          title="Let the next phone become the bound device"
          variant="outline"
          onPress={() => {
            Alert.alert(
              'Release this device?',
              'After you sign out, the next Team Leader sign-in becomes the bound device. Do that on the new phone soon.',
              [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Release and sign out',
                  style: 'destructive',
                  onPress: async () => {
                    try {
                      await releaseOwnerDevice();
                      await signOut();
                    } catch (e) {
                      Alert.alert('Could not release', (e as Error).message);
                    }
                  },
                },
              ],
            );
          }}
        />
      )}
      {revoked.length > 0 && <Text style={[styles.title, { marginTop: 8 }]}>Signed out</Text>}
      {revoked.map((d) => {
        const who = person(d);
        const isOvercam = d.app_kind === 'overcam';
        const isWeb = d.os_name?.toLowerCase() === 'web';
        const here = !isOvercam && !!mine && d.device_key === mine;
        const bound =
          !isWeb &&
          (isOvercam
            ? who.boundCamera != null && who.boundCamera === d.device_key
            : who.bound != null && who.bound === d.device_key);
        const busyKey = isOvercam ? `cam:${d.user_id}` : d.user_id;
        return (
          <Card key={d.id} style={{ gap: 4, opacity: 0.85 }}>
            <Text style={styles.title}>
              {who.name}
              {isOvercam ? ' · OverCam' : ''}
              {isWeb ? ' · Web' : ''}
              {bound ? ' · bound device' : ''}
            </Text>
            <Text style={styles.muted}>
              {[d.model, d.os_name].filter(Boolean).join(' · ') || 'Unknown device'} · signed out {when(d.revoked_at)}
            </Text>
            {bound && !here && (
              <Button
                title={isOvercam ? 'Release OverCam slot' : 'Release so they can use a new phone'}
                variant="outline"
                color={colors.out}
                loading={busy === busyKey}
                onPress={() => {
                  Alert.alert(
                    isOvercam ? 'Release OverCam slot?' : 'Release this account?',
                    isOvercam
                      ? `${who.name} can sign in to OverCam on a new phone.`
                      : `${who.name} can sign in on a new phone. That sign-in becomes the bound device.`,
                    [
                      { text: 'Cancel', style: 'cancel' },
                      {
                        text: 'Release',
                        style: 'destructive',
                        onPress: async () => {
                          setBusy(busyKey);
                          try {
                            if (isOvercam) await releaseCameraDevice(d.user_id);
                            else await releaseMemberDevice(d.user_id);
                            load();
                          } catch (e) {
                            Alert.alert('Could not release', (e as Error).message);
                          } finally {
                            setBusy(null);
                          }
                        },
                      },
                    ],
                  );
                }}
              />
            )}
          </Card>
        );
      })}
    </ScrollView>
  );
}

function hereIsBound(rows: MemberDevice[], mine: string) {
  return rows.some(
    (d) =>
      d.app_kind !== 'overcam' &&
      d.os_name?.toLowerCase() !== 'web' &&
      d.device_key === mine &&
      !d.revoked_at,
  );
}
