import { CameraView, useCameraPermissions } from 'expo-camera';
import * as ImageManipulator from 'expo-image-manipulator';
import { useRef, useState } from 'react';
import { Alert, Image, Modal, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { pickAndReadImageFile } from '../lib/imageRead';
import { colors, fs } from '../lib/theme';
import { Button, Text } from './ui';

export type ProofPhotoDraft = {
  id: string;
  uri: string;
  name: string;
  capturedAt: string;
};

export function ProofPhotoPicker({
  photos,
  onChange,
  maxPhotos = 5,
  title = 'Proof Photo (optional)',
  subtitle = 'Backed up automatically to Owner Google Drive and linked in Daily Journal.',
}: {
  photos: ProofPhotoDraft[];
  onChange: (next: ProofPhotoDraft[]) => void;
  maxPhotos?: number;
  title?: string;
  subtitle?: string;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const [cameraOpen, setCameraOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const camRef = useRef<CameraView>(null);

  const canAddMore = photos.length < maxPhotos;

  async function onPickStorage() {
    if (!canAddMore || busy) return;
    setBusy(true);
    try {
      const picked = await pickAndReadImageFile({ fastMode: true });
      if (!picked) return;
      const draft: ProofPhotoDraft = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        uri: picked.uri,
        name: picked.name,
        capturedAt: new Date().toISOString(),
      };
      onChange([...photos, draft]);
    } catch (e) {
      Alert.alert('Photo picker error', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function onOpenCamera() {
    if (!canAddMore || busy) return;
    if (Platform.OS !== 'web' && !permission?.granted) {
      const res = await requestPermission();
      if (!res.granted) {
        Alert.alert('Camera Permission', 'Allow camera access or choose PNG / Photo from storage.');
        return;
      }
    }
    setCameraOpen(true);
  }

  async function onCaptureCamera() {
    if (!camRef.current || busy) return;
    setBusy(true);
    try {
      const pic = await camRef.current.takePictureAsync({ quality: 0.84, skipProcessing: false });
      if (!pic?.uri) return;
      const resized = await ImageManipulator.manipulateAsync(
        pic.uri,
        [{ resize: { width: 1400 } }],
        { compress: 0.84, format: ImageManipulator.SaveFormat.JPEG },
      );
      const draft: ProofPhotoDraft = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        uri: resized.uri,
        name: `proof-${photos.length + 1}.jpg`,
        capturedAt: new Date().toISOString(),
      };
      onChange([...photos, draft]);
      setCameraOpen(false);
    } catch (e) {
      Alert.alert('Camera capture failed', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function removePhoto(id: string) {
    onChange(photos.filter((p) => p.id !== id));
  }

  return (
    <View style={s.wrap}>
      <View style={{ gap: 2 }}>
        <Text style={s.title}>
          {title} {photos.length > 0 ? `(${photos.length})` : ''}
        </Text>
        <Text style={s.sub}>{subtitle}</Text>
      </View>

      {photos.length > 0 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          {photos.map((p, idx) => (
            <View key={p.id} style={s.thumbBox}>
              <Image source={{ uri: p.uri }} style={s.thumbImg} resizeMode="cover" />
              <View style={s.thumbBar}>
                <Text style={s.thumbLabel} numberOfLines={1}>
                  P{String(idx + 1).padStart(2, '0')}
                </Text>
                <Pressable onPress={() => removePhoto(p.id)} hitSlop={8}>
                  <Text style={s.thumbRemove}>✕</Text>
                </Pressable>
              </View>
            </View>
          ))}
        </ScrollView>
      )}

      {canAddMore && (
        <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
          {Platform.OS !== 'web' && (
            <Button title="📷 Take Photo" variant="outline" onPress={onOpenCamera} disabled={busy} />
          )}
          <Button
            title={Platform.OS === 'web' ? '📁 Attach Proof PNG / Photo' : '📁 From Storage'}
            variant="outline"
            onPress={onPickStorage}
            loading={busy}
            disabled={busy}
          />
        </View>
      )}

      <Modal visible={cameraOpen} animationType="slide" onRequestClose={() => setCameraOpen(false)}>
        <SafeAreaView style={{ flex: 1, backgroundColor: '#0F172A' }}>
          <CameraView ref={camRef} style={{ flex: 1 }} facing="back" />
          <View style={s.camBar}>
            <Pressable onPress={() => setCameraOpen(false)} style={s.camCancel}>
              <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Cancel</Text>
            </Pressable>
            <Pressable onPress={onCaptureCamera} disabled={busy} style={s.camCapture}>
              <Text style={{ color: '#0F172A', fontWeight: '800', fontSize: fs(15) }}>
                {busy ? '...' : '📸 Capture Proof'}
              </Text>
            </Pressable>
          </View>
        </SafeAreaView>
      </Modal>
    </View>
  );
}

const s = StyleSheet.create({
  wrap: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    padding: 10,
    backgroundColor: colors.bg,
    gap: 8,
  },
  title: {
    fontSize: fs(13),
    fontWeight: '700',
    color: colors.text,
  },
  sub: {
    fontSize: fs(11),
    color: colors.muted,
  },
  thumbBox: {
    width: 88,
    borderRadius: 8,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  thumbImg: {
    width: 88,
    height: 70,
  },
  thumbBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  thumbLabel: {
    fontSize: fs(10),
    fontWeight: '800',
    color: colors.primary,
  },
  thumbRemove: {
    fontSize: fs(12),
    fontWeight: '800',
    color: colors.out,
  },
  camBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 16,
    backgroundColor: '#0F172A',
    gap: 12,
  },
  camCancel: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.3)',
  },
  camCapture: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 13,
    borderRadius: 10,
    backgroundColor: '#F59E0B',
  },
});
