import * as DocumentPicker from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const CSV_MIME = 'text/csv;charset=utf-8';

/**
 * Downloads (on Web) or opens the native Share sheet (on iOS/Android) for raw bytes
 * such as generated `.xlsx` workbooks or `.csv` spreadsheets.
 */
export async function saveAndShareBytes(
  filename: string,
  bytes: Uint8Array,
  mimeType: string,
  dialogTitle?: string,
): Promise<void> {
  if (Platform.OS === 'web') {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy.buffer], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }

  const file = new File(Paths.cache, filename);
  if (file.exists) {
    try {
      file.delete();
    } catch {
      // Ignore cleanup race and overwrite below
    }
  }
  file.create({ overwrite: true });
  await file.write(bytes);
  await Sharing.shareAsync(file.uri, {
    mimeType,
    dialogTitle: dialogTitle ?? filename,
  });
}

/**
 * Reads bytes from an Expo `DocumentPicker` asset cleanly on both Web (`File`/fetch) and Native (`expo-file-system`).
 */
export async function readPickedAssetBytes(
  asset: DocumentPicker.DocumentPickerAsset,
): Promise<Uint8Array> {
  if (Platform.OS === 'web') {
    if (asset.file) {
      const buf = await asset.file.arrayBuffer();
      return new Uint8Array(buf);
    }
    const res = await fetch(asset.uri);
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }
  try {
    return await new File(asset.uri).bytes();
  } catch {
    const res = await fetch(asset.uri);
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }
}
