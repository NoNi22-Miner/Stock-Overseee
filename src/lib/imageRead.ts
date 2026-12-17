import { Camera } from 'expo-camera';
import * as DocumentPicker from 'expo-document-picker';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { extractTextFromImage, isSupported as ocrSupported } from 'expo-text-extractor';
import { Platform } from 'react-native';

export type PickedImageResult = {
  uri: string;
  name: string;
  mimeType: string;
  barcodes: string[];
  textBlocks: string[];
  ocrAvailable: boolean;
};

/**
 * Optimizes an already-picked image on native, extracts barcodes/QR, and extracts OCR text lines.
 */
export async function readPickedImageAsset(
  asset: { uri: string; name?: string | null; mimeType?: string | null },
  opts: { fastMode?: boolean } = {}
): Promise<PickedImageResult> {
  let workUri = asset.uri;

  if (Platform.OS !== 'web') {
    try {
      const ctx = ImageManipulator.manipulate(asset.uri);
      if (opts.fastMode) {
        ctx.resize({ width: 1600 });
      }
      const rendered = await ctx.renderAsync();
      const saved = await rendered.saveAsync({
        format: SaveFormat.JPEG,
        compress: opts.fastMode ? 0.84 : 0.94,
      });
      if (saved?.uri) workUri = saved.uri;
    } catch {
      // Keep original URI if manipulation isn't available for this image
    }
  }

  let barcodes: string[] = [];
  try {
    const found = await Camera.scanFromURLAsync(workUri);
    barcodes = [...new Set(found.map((b) => b.data?.trim()).filter((v): v is string => Boolean(v)))];
  } catch {
    barcodes = [];
  }

  let textBlocks: string[] = [];
  if (ocrSupported && Platform.OS !== 'web') {
    try {
      const lines = await extractTextFromImage(workUri);
      textBlocks = (lines ?? []).map((s) => s.trim()).filter(Boolean);
    } catch {
      textBlocks = [];
    }
  }

  return {
    uri: workUri,
    name: asset.name || 'photo.png',
    mimeType: asset.mimeType || 'image/png',
    barcodes,
    textBlocks,
    ocrAvailable: ocrSupported && Platform.OS !== 'web',
  };
}

/**
 * Lets the user choose a PNG / JPG / WebP photo from phone or desktop storage, optimizes it on native,
 * scans any barcodes/QR inside the image, and extracts OCR text lines when supported.
 */
export async function pickAndReadImageFile(opts: { fastMode?: boolean } = {}): Promise<PickedImageResult | null> {
  const res = await DocumentPicker.getDocumentAsync({
    type: ['image/png', 'image/jpeg', 'image/webp', 'image/*'],
    copyToCacheDirectory: true,
  });
  if (res.canceled || !res.assets?.[0]) return null;
  return readPickedImageAsset(res.assets[0], opts);
}
