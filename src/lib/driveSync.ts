// Non-blocking Universal Proof Photo queue & Owner Google Drive router for Stock-Overseee.
// Routes uploads into YYYY-MM / YYYY-MM-DD / {Input,Output,Journal} / <Time>_<JournalCode>_<CustOrContainer>/
// and mirrors metadata into `drive_media` without blocking stock posting when offline or Drive is disconnected.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Paths } from 'expo-file-system';
import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { upsertDriveMedia, uploadPhotoToOwnerDrive } from './api';
import {
  buildDriveSearchDescription,
  formatDrivePhotoFilename,
  formatYYYYMMDDLocal,
  sanitizeAlnumUpper,
  type JournalDirection,
} from './journalCode';
import { isNetworkError, isOnline, newClientId, onQueueSync, useOnline } from './offline';
import type { DriveMediaCategory, DriveMediaPhase } from './types';

export type QueuedDrivePhoto = {
  client_id: string;
  local_uri: string;
  location_id: string | null;
  journal_code: string;
  photo_code: string;
  category: DriveMediaCategory;
  direction: JournalDirection;
  phase: DriveMediaPhase;
  customer_name?: string | null;
  container_number?: string | null;
  truck_plate?: string | null;
  item_name?: string | null;
  qty?: number | null;
  unit?: string | null;
  movement_id?: number | null;
  transfer_id?: string | null;
  doc_type?: string | null;
  doc_number?: string | null;
  job_ref?: string | null;
  captured_at: string;
  filename: string;
  month_folder: string;
  day_folder: string;
  job_folder: string;
  description: string;
  note?: string | null;
  status: 'pending' | 'drive_not_connected' | 'failed';
  error?: string;
};

let currentUserId = 'anon';
export function setDriveQueueUser(uid: string | null) {
  currentUserId = uid ?? 'anon';
  queueCache = null;
  notifyDriveQueue();
}

const driveQueueKey = () => `stockoversee:drive-queue:${currentUserId}`;
let queueCache: QueuedDrivePhoto[] | null = null;
const listeners = new Set<(q: QueuedDrivePhoto[]) => void>();

async function loadDriveQueue(): Promise<QueuedDrivePhoto[]> {
  if (queueCache) return queueCache;
  try {
    const raw = await AsyncStorage.getItem(driveQueueKey());
    queueCache = raw ? (JSON.parse(raw) as QueuedDrivePhoto[]) : [];
  } catch {
    queueCache = [];
  }
  return queueCache;
}

async function saveDriveQueue(q: QueuedDrivePhoto[]) {
  queueCache = q;
  notifyDriveQueue();
  try {
    await AsyncStorage.setItem(driveQueueKey(), JSON.stringify(q));
  } catch {
    // Keep in memory on storage quota error
  }
}

function notifyDriveQueue() {
  loadDriveQueue().then((q) => listeners.forEach((l) => l(q)));
}

export function useDriveQueue() {
  const [q, setQ] = useState<QueuedDrivePhoto[]>(queueCache ?? []);
  useEffect(() => {
    listeners.add(setQ);
    loadDriveQueue().then(setQ);
    return () => {
      listeners.delete(setQ);
    };
  }, []);
  return q;
}

function safeSlug(input: string, maxLen = 32): string {
  return (
    input
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, maxLen) || 'StockOversee'
  );
}

export function categoryForMovementKind(kind: 'IN' | 'OUT' | 'TRANSFER' | 'ADJUST' | 'JOURNAL'): DriveMediaCategory {
  if (kind === 'IN') return 'input';
  if (kind === 'OUT') return 'output';
  if (kind === 'TRANSFER') return 'transfer';
  if (kind === 'ADJUST') return 'adjust';
  return 'journal';
}

async function persistLocalPhotoCopy(uri: string, clientId: string): Promise<string> {
  if (Platform.OS === 'web') return uri;
  try {
    const src = new File(uri);
    const dest = new File(Paths.document, `driveq-${clientId}.jpg`);
    if (dest.exists) return dest.uri;
    src.copy(dest);
    return dest.uri;
  } catch {
    return uri;
  }
}

async function readImageBase64(uri: string): Promise<string> {
  if (Platform.OS === 'web') {
    const resp = await fetch(uri);
    const blob = await resp.blob();
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read selected image'));
      reader.onload = () => {
        const res = String(reader.result ?? '');
        const idx = res.indexOf('base64,');
        resolve(idx >= 0 ? res.slice(idx + 7) : res);
      };
      reader.readAsDataURL(blob);
    });
  }
  const f = new File(uri);
  return await f.base64();
}

async function tryUploadQueuedPhoto(
  item: QueuedDrivePhoto,
): Promise<{ done: boolean; skipped: boolean; reason?: string; webViewLink?: string | null }> {
  const base64 = await readImageBase64(item.local_uri);
  const res = await uploadPhotoToOwnerDrive({
    clientId: item.client_id,
    monthFolder: item.month_folder,
    dayFolder: item.day_folder,
    jobFolder: item.job_folder,
    fileName: item.filename,
    imageBase64: base64,
    category: item.category,
    direction: item.direction,
    phase: item.phase,
    journalCode: item.journal_code,
    photoCode: item.photo_code,
    description: item.description,
    locationId: item.location_id,
    customerName: item.customer_name ?? null,
    containerNumber: item.container_number ?? null,
    truckPlate: item.truck_plate ?? null,
    itemName: item.item_name ?? null,
    qty: item.qty ?? null,
    unit: item.unit ?? null,
    movementId: item.movement_id ?? null,
    transferId: item.transfer_id ?? null,
    docType: item.doc_type ?? null,
    docNumber: item.doc_number ?? null,
    jobRef: item.job_ref ?? null,
    capturedAt: item.captured_at,
    note: item.note ?? null,
  });

  if (res.skipped) {
    await upsertDriveMedia({
      clientId: item.client_id,
      locationId: item.location_id,
      journalCode: item.journal_code,
      photoCode: item.photo_code,
      category: item.category,
      direction: item.direction,
      phase: item.phase,
      customerName: item.customer_name ?? null,
      containerNumber: item.container_number ?? null,
      truckPlate: item.truck_plate ?? null,
      itemName: item.item_name ?? null,
      qty: item.qty ?? null,
      unit: item.unit ?? null,
      movementId: item.movement_id ?? null,
      transferId: item.transfer_id ?? null,
      docType: item.doc_type ?? null,
      docNumber: item.doc_number ?? null,
      jobRef: item.job_ref ?? null,
      filename: item.filename,
      capturedAt: item.captured_at,
      uploadStatus: 'pending',
      lastError: res.reason || 'drive_not_connected',
      note: item.note ?? null,
    }).catch(() => {});
    return { done: false, skipped: true, reason: res.reason || 'drive_not_connected' };
  }

  return {
    done: true,
    skipped: false,
    webViewLink: res.drive_web_view_link ?? res.web_view_link ?? null,
  };
}

/**
 * Enqueues a proof/journal photo and attempts immediate Owner Google Drive upload if online.
 * Never throws or blocks stock movement / journal confirmation.
 */
export async function submitProofPhoto(input: {
  clientId?: string;
  uri: string;
  locationId: string | null;
  journalCode: string;
  photoCode: string;
  index?: number;
  category: DriveMediaCategory;
  direction: JournalDirection;
  phase?: DriveMediaPhase;
  customerName?: string | null;
  containerNumber?: string | null;
  truckPlate?: string | null;
  itemName?: string | null;
  qty?: number | null;
  unit?: string | null;
  movementId?: number | null;
  transferId?: string | null;
  docType?: string | null;
  docNumber?: string | null;
  jobRef?: string | null;
  capturedAt?: string;
  note?: string | null;
}): Promise<{
  status: 'uploaded' | 'queued' | 'drive_not_connected' | 'failed';
  webViewLink?: string | null;
  error?: string;
}> {
  if (Platform.OS === 'web') {
    return {
      status: 'failed',
      error: 'Visual proof-of-work photos are mobile-only; Live Web App is for paper data entry.',
    };
  }
  const clientId = input.clientId || newClientId();
  const capturedAt = input.capturedAt || new Date().toISOString();
  const dt = new Date(capturedAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  const dayFolder = formatYYYYMMDDLocal(dt);
  const monthFolder = dayFolder.slice(0, 7);
  const hhmm = `${pad(dt.getHours())}-${pad(dt.getMinutes())}`;
  const cleanJournal = sanitizeAlnumUpper(input.journalCode, 40) || 'DJ';
  const cleanPhoto = sanitizeAlnumUpper(input.photoCode, 48) || `${cleanJournal}P01`;
  const custOrCtr = [input.customerName?.trim(), input.containerNumber?.trim()]
    .filter(Boolean)
    .join(' ');
  const folderSuffix = custOrCtr || input.docNumber?.trim() || input.docType?.trim() || 'Entry';
  const jobFolder = `${hhmm}_${cleanJournal}_${safeSlug(folderSuffix, 30)}`;
  const filename = formatDrivePhotoFilename({
    index: input.index ?? 1,
    photoCode: cleanPhoto,
    direction: input.direction,
    customerOrContainer: folderSuffix,
    itemOrPhase: input.itemName || input.phase || 'Proof',
    qty: input.qty,
    unit: input.unit,
  });
  const description = buildDriveSearchDescription({
    photoCode: cleanPhoto,
    journalCode: cleanJournal,
    customerName: input.customerName,
    containerNumber: input.containerNumber,
    truckPlate: input.truckPlate,
    itemName: input.itemName,
    qty: input.qty,
    unit: input.unit,
    docType: input.docType,
    docNumber: input.docNumber,
    note: input.note,
  });
  const persistedUri = await persistLocalPhotoCopy(input.uri, clientId);

  const item: QueuedDrivePhoto = {
    client_id: clientId,
    local_uri: persistedUri,
    location_id: input.locationId,
    journal_code: cleanJournal,
    photo_code: cleanPhoto,
    category: input.category,
    direction: input.direction,
    phase: input.phase ?? 'doc',
    customer_name: input.customerName ?? null,
    container_number: input.containerNumber ?? null,
    truck_plate: input.truckPlate ?? null,
    item_name: input.itemName ?? null,
    qty: input.qty ?? null,
    unit: input.unit ?? null,
    movement_id: input.movementId ?? null,
    transfer_id: input.transferId ?? null,
    doc_type: input.docType ?? null,
    doc_number: input.docNumber ?? null,
    job_ref: input.jobRef ?? null,
    captured_at: capturedAt,
    filename,
    month_folder: monthFolder,
    day_folder: dayFolder,
    job_folder: jobFolder,
    description,
    note: input.note ?? null,
    status: 'pending',
  };

  if (isOnline()) {
    try {
      const up = await tryUploadQueuedPhoto(item);
      if (up.done) {
        return { status: 'uploaded', webViewLink: up.webViewLink };
      }
      if (up.skipped) {
        await saveDriveQueue([...(await loadDriveQueue()), { ...item, status: 'drive_not_connected', error: up.reason }]);
        return { status: 'drive_not_connected' };
      }
    } catch (e) {
      const msg = (e as Error).message;
      await upsertDriveMedia({
        clientId: item.client_id,
        locationId: item.location_id,
        journalCode: item.journal_code,
        photoCode: item.photo_code,
        category: item.category,
        direction: item.direction,
        phase: item.phase,
        customerName: item.customer_name,
        containerNumber: item.container_number,
        truckPlate: item.truck_plate,
        itemName: item.item_name,
        qty: item.qty,
        unit: item.unit,
        movementId: item.movement_id,
        transferId: item.transfer_id,
        docType: item.doc_type,
        docNumber: item.doc_number,
        jobRef: item.job_ref,
        filename: item.filename,
        capturedAt: item.captured_at,
        uploadStatus: 'failed',
        lastError: msg,
        note: item.note,
      }).catch(() => {});
      await saveDriveQueue([
        ...(await loadDriveQueue()),
        { ...item, status: isNetworkError(e) ? 'pending' : 'failed', error: msg },
      ]);
      return { status: isNetworkError(e) ? 'queued' : 'failed', error: msg };
    }
  }

  await saveDriveQueue([...(await loadDriveQueue()), item]);
  return { status: 'queued' };
}

let driveSyncing: Promise<{ uploaded: number; remaining: number }> | null = null;

export function syncDriveQueue(includeDisconnected = false) {
  if (Platform.OS === 'web') {
    return Promise.resolve({ uploaded: 0, remaining: 0 });
  }
  if (driveSyncing) return driveSyncing;
  driveSyncing = (async () => {
    let uploaded = 0;
    const queue = [...(await loadDriveQueue())];
    for (const item of queue) {
      if (!isOnline()) break;
      if (item.status === 'drive_not_connected' && !includeDisconnected) continue;
      if (item.status === 'failed' && !includeDisconnected) continue;
      try {
        const up = await tryUploadQueuedPhoto(item);
        if (up.done) {
          uploaded++;
          await saveDriveQueue((await loadDriveQueue()).filter((x) => x.client_id !== item.client_id));
        } else if (up.skipped) {
          await saveDriveQueue(
            (await loadDriveQueue()).map((x) =>
              x.client_id === item.client_id ? { ...x, status: 'drive_not_connected', error: up.reason } : x,
            ),
          );
          break;
        }
      } catch (e) {
        if (isNetworkError(e)) break;
        const msg = (e as Error).message;
        await saveDriveQueue(
          (await loadDriveQueue()).map((x) =>
            x.client_id === item.client_id ? { ...x, status: 'failed', error: msg } : x,
          ),
        );
      }
    }
    const remaining = (await loadDriveQueue()).length;
    return { uploaded, remaining };
  })().finally(() => {
    driveSyncing = null;
  });
  return driveSyncing;
}

export function useDriveAutoSync() {
  const online = useOnline();
  const q = useDriveQueue();
  const hasPending = Platform.OS !== 'web' && q.some((x) => x.status === 'pending');

  useEffect(() => {
    if (Platform.OS === 'web') return;
    if (online && hasPending) {
      syncDriveQueue(false);
    }
  }, [online, hasPending]);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    return onQueueSync(() => {
      syncDriveQueue(false);
    });
  }, []);
}
