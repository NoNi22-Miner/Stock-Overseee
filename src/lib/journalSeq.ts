import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { getNextJournalSeq } from './api';
import { currentDeviceKey, loadDeviceKey } from './device';
import { buildJournalPrefix, deriveStaffTag, formatJournalCode } from './journalCode';

const SEQ_KEY_PREFIX = 'stockoversee:journal-seq:';

function seqStorageKey(userId: string, prefix: string): string {
  return `${SEQ_KEY_PREFIX}${userId}:${prefix}`;
}

export type JournalProfileIdentity = {
  user_code?: string | null;
  username?: string | null;
  display_name?: string | null;
};

export async function resolveStockJournalIdentity(
  profile: JournalProfileIdentity | null | undefined,
  date: Date | string = new Date(),
): Promise<{ staffTag: string; isWeb: boolean; deviceKey: string | null; prefix: string }> {
  const isWeb = Platform.OS === 'web';
  const rawKey = currentDeviceKey() || (await loadDeviceKey().catch(() => ''));
  const deviceKey = isWeb ? (rawKey.startsWith('oc-web-') ? rawKey : `oc-web-${rawKey.replace(/^web-/, '')}`) : rawKey;
  const staffTag = deriveStaffTag({
    userCode: profile?.user_code,
    username: profile?.username,
    displayName: profile?.display_name,
  });
  const prefix = buildJournalPrefix({ date, staffTag, isWeb, deviceKey });
  return { staffTag, isWeb, deviceKey, prefix };
}

export async function seedStockJournalCounter(opts: {
  userId: string;
  profile: JournalProfileIdentity | null | undefined;
  date?: Date | string;
}): Promise<{ prefix: string; nextSeq: number }> {
  const { prefix } = await resolveStockJournalIdentity(opts.profile, opts.date);
  const key = seqStorageKey(opts.userId, prefix);
  let storedLast = 0;
  try {
    const raw = await AsyncStorage.getItem(key);
    storedLast = Math.max(0, Math.floor(Number(raw) || 0));
  } catch {
    storedLast = 0;
  }

  let serverNext = 1;
  try {
    const fetched = await Promise.race<number>([
      getNextJournalSeq(prefix),
      new Promise<number>((resolve) => setTimeout(() => resolve(1), 1200)),
    ]);
    if (Number.isFinite(fetched) && fetched >= 1) serverNext = Math.floor(fetched);
  } catch {
    serverNext = 1;
  }

  const nextSeq = Math.max(storedLast + 1, serverNext);
  if (nextSeq - 1 > storedLast) {
    await AsyncStorage.setItem(key, String(nextSeq - 1)).catch(() => {});
  }
  return { prefix, nextSeq };
}

/** Allocates and persists a per-day Staff-ID `journal_code` for Stock Overseee scans / standalone journal uploads. */
export async function allocateStockJournalCode(opts: {
  userId: string;
  profile: JournalProfileIdentity | null | undefined;
  date?: Date | string;
}): Promise<{ journalCode: string; prefix: string; seq: number }> {
  const { staffTag, isWeb, deviceKey, prefix } = await resolveStockJournalIdentity(opts.profile, opts.date);
  const { nextSeq } = await seedStockJournalCounter(opts);
  const key = seqStorageKey(opts.userId, prefix);
  await AsyncStorage.setItem(key, String(nextSeq)).catch(() => {});

  const journalCode = formatJournalCode({
    date: opts.date,
    staffTag,
    isWeb,
    deviceKey,
    seq: nextSeq,
  });
  return { journalCode, prefix, seq: nextSeq };
}
