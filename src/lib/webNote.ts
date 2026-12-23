import type { MovementKind } from './types';

export const WEB_UPDATE_NOTE_TAG = 'Updated with WEB';
export type WebActionKind = 'INPUT' | 'OUTPUT' | 'TRANSFER' | 'ADJUST';

const WEB_NOTE_RE = /\bupdated with web(?:\s*\((INPUT|OUTPUT|TRANSFER|ADJUST)\)|\b)/i;

export function webActionKindFor(kind?: MovementKind | WebActionKind | null): WebActionKind | null {
  if (!kind) return null;
  const up = String(kind).trim().toUpperCase();
  if (up === 'IN' || up === 'INPUT') return 'INPUT';
  if (up === 'OUT' || up === 'OUTPUT') return 'OUTPUT';
  if (up === 'TRANSFER') return 'TRANSFER';
  if (up === 'ADJUST' || up === 'OPNAME') return 'ADJUST';
  return null;
}

/** Formats the directional audit tag stamped on Web actions (e.g. `Updated with WEB (INPUT)` or `Updated with WEB (ADJUST)`). */
export function webNoteTagForKind(kind?: MovementKind | WebActionKind | null): string {
  const act = webActionKindFor(kind);
  return act ? `${WEB_UPDATE_NOTE_TAG} (${act})` : WEB_UPDATE_NOTE_TAG;
}

/** Extracts `INPUT`, `OUTPUT`, `TRANSFER`, or `ADJUST` when present on a Web audit note. */
export function extractWebNoteKind(note?: string | null): WebActionKind | null {
  const m = WEB_NOTE_RE.exec(note ?? '');
  if (!m?.[1]) return null;
  return webActionKindFor(m[1].toUpperCase() as WebActionKind);
}

/**
 * Strips any prior `Updated with WEB` (including `(INPUT/OUTPUT/TRANSFER/ADJUST)`) tag so
 * repeating or editing a historical movement from a phone does not copy a stale Web label;
 * Web writes are re-tagged cleanly on submit.
 */
export function stripWebNote(note?: string | null): string {
  const raw = (note ?? '').trim();
  if (!raw) return '';
  return raw
    .replace(/\s*·\s*Updated with WEB(?:\s*\((?:INPUT|OUTPUT|TRANSFER|ADJUST)\))?/gi, '')
    .replace(/\bUpdated with WEB\b(?:\s*\((?:INPUT|OUTPUT|TRANSFER|ADJUST)\))?(?:\s*·\s*)?/gi, '')
    .replace(/^[\s·]+|[\s·]+$/g, '')
    .trim();
}

/** Checks whether a note carries the `Updated with WEB` audit tag. */
export function hasWebNote(note?: string | null): boolean {
  return /\bupdated with web\b/i.test(note ?? '');
}

/**
 * Appends `Updated with WEB` (or directional `Updated with WEB (INPUT/OUTPUT/TRANSFER/ADJUST)`)
 * without duplicating if already present.
 */
export function appendWebNote(note?: string | null, kind?: MovementKind | WebActionKind | null): string {
  const tag = webNoteTagForKind(kind);
  const clean = stripWebNote(note);
  if (!clean) return tag;
  return `${clean} · ${tag}`;
}
