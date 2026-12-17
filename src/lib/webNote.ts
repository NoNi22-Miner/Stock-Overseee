export const WEB_UPDATE_NOTE_TAG = 'Updated with WEB';

/**
 * Strips any prior `Updated with WEB` tag so repeating or editing a historical movement
 * from a phone does not copy a stale Web label; Web writes are re-tagged cleanly on submit.
 */
export function stripWebNote(note?: string | null): string {
  const raw = (note ?? '').trim();
  if (!raw) return '';
  return raw
    .replace(/\s*·\s*Updated with WEB/gi, '')
    .replace(/\bUpdated with WEB\b(?:\s*·\s*)?/gi, '')
    .trim();
}

/**
 * Appends `Updated with WEB` without duplicating if already present.
 */
export function appendWebNote(note?: string | null): string {
  const clean = (note ?? '').trim();
  if (!clean) return WEB_UPDATE_NOTE_TAG;
  if (/\bupdated with web\b/i.test(clean)) return clean;
  return `${clean} · ${WEB_UPDATE_NOTE_TAG}`;
}
