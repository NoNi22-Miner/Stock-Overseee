import type { Session } from '@supabase/supabase-js';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { deviceGateFrom, registerDevice } from './device';
import { setDriveQueueUser } from './driveSync';
import { cacheGet, cacheSet, isNetworkError, setOfflineScope } from './offline';
import { FREE_INFO, getPlanInfo, type PlanInfo } from './plan';
import { registerForPush, unregisterPush, watchPushToken } from './push';
import type { Role } from './roles';
import { supabase } from './supabase';

export type Profile = {
  id: string;
  user_code: string | null;
  display_name: string;
  role: Role | null;
  is_active: boolean;
  can_transfer: boolean;
  can_web_editor: boolean;
  team_id: string | null;
  username: string | null;
  all_locations: boolean;
  notify_changes: boolean;
};

type AuthState = {
  session: Session | null;
  profile: Profile | null;
  loading: boolean;
  profileError: string | null;
  /** Locations this member may use (every team location for the Team Leader). */
  myLocations: string[];
  /** The team's plan, limits and what is locked. */
  plan: PlanInfo;
  /** Set when this sign-in must replace the Team Leader's bound device, or was signed out. */
  deviceGate: null | 'replace' | 'revoked' | 'bound';
  confirmReplaceDevice: () => Promise<void>;
  reloadProfile: () => Promise<void>;
  signOut: () => Promise<void>;
};

const AuthContext = createContext<AuthState>({
  session: null,
  profile: null,
  loading: true,
  profileError: null,
  myLocations: [],
  plan: FREE_INFO,
  deviceGate: null,
  confirmReplaceDevice: async () => {},
  reloadProfile: async () => {},
  signOut: async () => {},
});

const HEARTBEAT_MS = 60_000;

function ping(online: boolean) {
  supabase.rpc('touch_presence', { p_online: online }).then(
    () => {},
    () => {},
  );
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [sessionLoading, setSessionLoading] = useState(true);
  const [profile, setProfile] = useState<Profile | null>(null);
  // Which user the current profile was loaded for (null = not loaded yet).
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [myLocations, setMyLocations] = useState<string[]>([]);
  const [plan, setPlan] = useState<PlanInfo>(FREE_INFO);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [deviceGate, setDeviceGate] = useState<null | 'replace' | 'revoked' | 'bound'>(null);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setSessionLoading(false);
    });
    const { data } = supabase.auth.onAuthStateChange((_event, s) => {
      setSession(s);
      setSessionLoading(false);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  const userId = session?.user.id ?? null;

  const reloadProfile = useCallback(async () => {
    setOfflineScope(userId);
    setDriveQueueUser(userId);
    if (!userId) {
      setProfile(null);
      return;
    }
    setProfileError(null);
    const { data, error } = await supabase
      .from('profiles')
      .select(
        'id, user_code, display_name, role, is_active, can_transfer, can_web_editor, team_id, username, all_locations, notify_changes',
      )
      .eq('id', userId)
      .maybeSingle();
    // Offline: use the copy saved on this phone at the last sign-in.
    if (error && isNetworkError(error)) {
      const copy = await cacheGet<{ profile: Profile; myLocations: string[]; plan?: PlanInfo }>('me');
      if (copy) {
        setProfile(copy.value.profile);
        setMyLocations(copy.value.myLocations);
        setPlan(copy.value.plan ?? FREE_INFO);
        setLoadedFor(userId);
        return;
      }
    }
    if (error) setProfileError(error.message);
    const p = (data as Profile | null) ?? null;
    let ids: string[] = [];
    let info = FREE_INFO;
    let initialGate: null | 'replace' | 'revoked' | 'bound' = null;
    if (p?.role && p.is_active) {
      const [{ data: rows }, planInfo, gateResult] = await Promise.all([
        supabase.rpc('my_location_ids'),
        getPlanInfo().catch(() => FREE_INFO),
        registerDevice(false).catch(() => ({ ok: true as const })),
      ]);
      ids = ((rows ?? []) as (string | { my_location_ids: string })[]).map((r) =>
        typeof r === 'string' ? r : r.my_location_ids,
      );
      info = planInfo;
      initialGate = deviceGateFrom(gateResult);
    }
    setMyLocations(ids);
    setPlan(info);
    setDeviceGate(initialGate);
    setProfile(p);
    if (p) cacheSet('me', { profile: p, myLocations: ids, plan: info });
    setLoadedFor(userId);
  }, [userId]);

  useEffect(() => {
    reloadProfile();
  }, [reloadProfile]);

  // Tell the team which device this sign-in is, and refresh last-seen about once a minute.
  const active = !!profile?.role && profile.is_active;
  const confirmReplaceDevice = useCallback(async () => {
    const result = await registerDevice(true);
    setDeviceGate(deviceGateFrom(result));
  }, []);
  useEffect(() => {
    if (!active) {
      setDeviceGate(null);
      return;
    }
    let stop = false;
    const run = () => {
      registerDevice(false)
        .then((result) => {
          if (stop) return;
          setDeviceGate(deviceGateFrom(result));
        })
        .catch(() => {});
    };
    const timer = setInterval(run, HEARTBEAT_MS);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [active, userId]);

  // "Online" heartbeat while the app is open and in the foreground.
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      ping(true);
      if (!timer) timer = setInterval(() => ping(true), HEARTBEAT_MS);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
      ping(false);
    };
    if (AppState.currentState === 'active') start();
    const sub = AppState.addEventListener('change', (s) => (s === 'active' ? start() : stop()));
    return () => {
      sub.remove();
      if (timer) clearInterval(timer);
    };
  }, [active, userId]);

  // Register this phone for push notifications once the member is signed in.
  useEffect(() => {
    if (!active) return;
    registerForPush();
    return watchPushToken();
  }, [active, userId]);

  const signOut = useCallback(async () => {
    await unregisterPush();
    try {
      await supabase.rpc('touch_presence', { p_online: false });
    } catch {
      // ignore: going offline is best effort
    }
    await supabase.auth.signOut();
    setProfile(null);
  }, []);

  const loading = sessionLoading || (!!userId && loadedFor !== userId);

  return (
    <AuthContext.Provider
      value={{
        session,
        profile,
        loading,
        profileError,
        myLocations,
        plan,
        deviceGate,
        confirmReplaceDevice,
        reloadProfile,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);

/** The member's role; a member locked by the plan works as an Onlooker (view only). */
export function useRole(): Role | null {
  const { profile, plan } = useAuth();
  if (!profile?.is_active || !profile.role) return null;
  return plan.locked && profile.role !== 'owner' ? 'onlooker' : profile.role;
}

/** Whether the signed-in member may use a location (Team Leader / "All locations" = every one). */
export function useLocationAccess(): (locationId: string | null | undefined) => boolean {
  const { profile, myLocations } = useAuth();
  const all = profile?.role === 'owner' || !!profile?.all_locations;
  return useCallback((id) => !!id && (all || myLocations.includes(id)), [all, myLocations]);
}

/** Like useLocationAccess, but locations locked by the plan take no stock moves. */
export function useMoveAccess(): (locationId: string | null | undefined) => boolean {
  const canUse = useLocationAccess();
  const { plan } = useAuth();
  return useCallback((id) => canUse(id) && !plan.locked_locations.includes(id ?? ''), [canUse, plan.locked_locations]);
}
