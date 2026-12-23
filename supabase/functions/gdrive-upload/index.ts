// Universal Google Drive uploader for OverCam & Stock Overseee:
//   <Root>/YYYY-MM/YYYY-MM-DD/{Input,Output,Journal}/<Time>_<JournalCode>_<CustOrContainer>/<NN>-<PhotoCode>-...jpg
// Hardened with:
//   - Active device session & 1-phone binding verification (matching private.reject_blocked_device)
//   - Location scope & cross-team linkage verification
//   - Strict image MIME magic-byte & size checks (JPEG / PNG / WebP <= 5 MB)
//   - Optional ALLOWED_ORIGINS allowlist for CORS tightening
// Staff devices authenticate with their Supabase JWT and never see the Owner's Google tokens.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { handleArchiveExData, handleNotarizeRevision, type DriveCtx } from './actions.ts';

const BASE_CORS = {
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const MAX_BASE64_CHARS = 7_000_000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getAllowedOrigins(): string[] {
  return (Deno.env.get('ALLOWED_ORIGINS') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveCors(req: Request): { headers: Record<string, string>; originAllowed: boolean } {
  const allowList = getAllowedOrigins();
  const origin = req.headers.get('Origin') ?? '';
  if (allowList.length === 0) {
    return { headers: { ...BASE_CORS, 'Access-Control-Allow-Origin': '*' }, originAllowed: true };
  }
  if (!origin) {
    return { headers: { ...BASE_CORS, Vary: 'Origin' }, originAllowed: true };
  }
  if (allowList.includes(origin)) {
    return { headers: { ...BASE_CORS, 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }, originAllowed: true };
  }
  return { headers: { ...BASE_CORS, Vary: 'Origin' }, originAllowed: false };
}

function json(body: unknown, status = 200, corsHeaders: Record<string, string> = { ...BASE_CORS, 'Access-Control-Allow-Origin': '*' }) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function secretKey(): string {
  const keys = Deno.env.get('SUPABASE_SECRET_KEYS');
  if (keys) {
    try {
      const k = JSON.parse(keys).default;
      if (k) return k;
    } catch {
      // fall back to legacy service role key
    }
  }
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
}

const admin = createClient(Deno.env.get('SUPABASE_URL')!, secretKey(), {
  auth: { persistSession: false, autoRefreshToken: false },
});

function decodeJwtSessionId(jwt: string): string | null {
  try {
    const parts = jwt.split('.');
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const parsed = JSON.parse(atob(pad)) as { session_id?: unknown };
    return typeof parsed.session_id === 'string' && parsed.session_id.trim() ? parsed.session_id.trim() : null;
  } catch {
    return null;
  }
}

function appendWebNote(note: string | null | undefined): string {
  const clean = (note ?? '').trim();
  if (/\bUpdated with WEB\b/i.test(clean)) return clean;
  return clean ? `${clean} · Updated with WEB` : 'Updated with WEB';
}

function detectImageMime(bytes: Uint8Array): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

async function verifyDeviceSession(
  jwt: string,
  profile: {
    id: string;
    role: string;
    bound_device_key: string | null;
    bound_camera_device_key: string | null;
  },
): Promise<{ ok: true; isWeb: boolean } | { ok: false; error: string }> {
  const sessionId = decodeJwtSessionId(jwt);
  if (!sessionId) return { ok: true, isWeb: false };

  const { data: sess } = await admin
    .from('device_sessions')
    .select('session_id, revoked_at, member_devices(app_kind, device_key, os_name, revoked_at)')
    .eq('session_id', sessionId)
    .eq('user_id', profile.id)
    .maybeSingle();

  const devRaw = sess?.member_devices;
  const dev = Array.isArray(devRaw) ? devRaw[0] : devRaw;
  if (sess?.revoked_at || dev?.revoked_at) {
    return { ok: false, error: 'This device was signed out by the Team Leader. Sign in again if allowed.' };
  }
  if (!dev?.device_key) {
    if (profile.bound_device_key || profile.bound_camera_device_key) {
      return { ok: false, error: 'This sign-in is not registered on a device yet.' };
    }
    return { ok: true, isWeb: false };
  }
  if ((dev.os_name ?? '').toLowerCase() === 'web') {
    return { ok: true, isWeb: true };
  }
  const expected = dev.app_kind === 'overcam' ? profile.bound_camera_device_key : profile.bound_device_key;
  if (expected && dev.device_key !== expected) {
    return { ok: false, error: 'This account is registered to another device. Ask the Team Leader to release it.' };
  }
  return { ok: true, isWeb: false };
}

async function deriveAesKey(): Promise<CryptoKey> {
  const raw = Deno.env.get('GDRIVE_TOKEN_KEY') || '';
  if (raw.length < 16) throw new Error('Missing GDRIVE_TOKEN_KEY secret');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['decrypt']);
}

async function decryptToken(encoded: string): Promise<string> {
  const key = await deriveAesKey();
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  const iv = bytes.slice(0, 12);
  const ct = bytes.slice(12);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return new TextDecoder().decode(pt);
}

async function getAccessToken(refreshToken: string): Promise<string> {
  const clientId = Deno.env.get('GOOGLE_CLIENT_ID');
  const clientSecret = Deno.env.get('GOOGLE_CLIENT_SECRET');
  if (!clientId || !clientSecret) throw new Error('Google OAuth secrets not configured');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
  });
  const body = (await res.json()) as { access_token?: string; error_description?: string };
  if (!res.ok || !body.access_token) {
    throw new Error(body.error_description || 'Could not refresh Owner Google Drive token');
  }
  return body.access_token;
}

function safeSegment(name: string, maxLen = 140): string {
  return name.replace(/[\\/:*?"<>|']/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen) || 'OverCam';
}

function resolveCategoryFolder(category?: string, jobFolder?: string): string | null {
  const c = (category ?? '').trim().toLowerCase();
  if (c === 'input' || c === 'overcam_bongkar') return 'Input';
  if (c === 'output' || c === 'overcam_muat' || c === 'transfer') return 'Output';
  if (c === 'journal' || c === 'adjust') return 'Journal';

  const jf = (jobFolder ?? '').toUpperCase();
  if (jf.includes('_BONGKAR_')) return 'Input';
  if (jf.includes('_MUAT_')) return 'Output';
  return null;
}

function sanitizeToken(raw?: string | null): string {
  return (raw ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
}

async function ensureChildFolder(accessToken: string, parentId: string, name: string): Promise<string> {
  const clean = safeSegment(name, 95);
  const escaped = clean.replace(/'/g, "\\'");
  const q = encodeURIComponent(
    `'${parentId}' in parents and name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
  );
  const search = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (search.ok) {
    const found = (await search.json()) as { files?: { id: string }[] };
    if (found.files?.[0]?.id) return found.files[0].id;
  }
  const create = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: clean,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId],
    }),
  });
  if (!create.ok) throw new Error(`Failed creating Drive folder ${clean}: ${await create.text()}`);
  const created = (await create.json()) as { id: string };
  return created.id;
}

Deno.serve(async (req) => {
  const { headers: corsHeaders, originAllowed } = resolveCors(req);
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (!originAllowed) return json({ error: 'Origin not allowed' }, 403, corsHeaders);
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405, corsHeaders);

  try {
    const authHeader = req.headers.get('Authorization') ?? '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '');
    if (!jwt) return json({ error: 'Not signed in' }, 401, corsHeaders);

    const { data: userRes, error: userErr } = await admin.auth.getUser(jwt);
    if (userErr || !userRes.user) return json({ error: 'Invalid session' }, 401, corsHeaders);

    const { data: profile, error: profErr } = await admin
      .from('profiles')
      .select('id, team_id, role, is_active, all_locations, display_name, user_code, bound_device_key, bound_camera_device_key')
      .eq('id', userRes.user.id)
      .single();
    if (profErr || !profile || !profile.is_active || !profile.team_id) {
      return json({ error: 'Account has no active team' }, 403, corsHeaders);
    }
    if (!['owner', 'oversee', 'staff'].includes(profile.role)) {
      return json({ error: 'Your role cannot upload photos' }, 403, corsHeaders);
    }

    const sessionCheck = await verifyDeviceSession(jwt, profile);
    if (!sessionCheck.ok) {
      return json({ error: sessionCheck.error }, 403, corsHeaders);
    }

    const rawBody = (await req.clone().json().catch(() => ({}))) as Record<string, unknown>;
    const action = typeof rawBody.action === 'string' ? rawBody.action.trim() : 'upload_photo';

    if (action === 'archive_exdata' || action === 'notarize_revision') {
      const ctx: DriveCtx = {
        admin,
        jwt,
        profile,
        isWeb: sessionCheck.isWeb,
        corsHeaders,
        json,
        ensureChildFolder,
        resolveCategoryFolder,
        safeSegment,
        getTeamDriveAccess: async (teamId: string) => {
          const { data: conn } = await admin
            .from('team_drive_connections')
            .select('encrypted_refresh_token, root_folder_id, owner_email')
            .eq('team_id', teamId)
            .maybeSingle();
          if (!conn?.encrypted_refresh_token || !conn?.root_folder_id) return null;
          const refreshToken = await decryptToken(conn.encrypted_refresh_token);
          const accessToken = await getAccessToken(refreshToken);
          return {
            accessToken,
            rootFolderId: conn.root_folder_id,
            ownerEmail: conn.owner_email ?? '',
          };
        },
      };
      if (action === 'archive_exdata') {
        return await handleArchiveExData(ctx, rawBody);
      }
      return await handleNotarizeRevision(ctx, rawBody);
    }

    if (sessionCheck.isWeb) {
      return json(
        { error: 'Visual proof-of-work photo uploads are mobile-only. Live Web App is for paper data entry and read-only viewing.' },
        403,
        corsHeaders,
      );
    }

    const body = (await req.json()) as {
      month_folder: string;
      day_folder: string;
      job_folder: string;
      file_name: string;
      image_base64: string;
      category?: string;
      direction?: string;
      phase?: string;
      journal_code?: string;
      photo_code?: string;
      description?: string;
      client_id?: string;
      location_id?: string | null;
      customer_name?: string | null;
      container_number?: string | null;
      truck_plate?: string | null;
      item_name?: string | null;
      qty?: number | null;
      unit?: string | null;
      overcam_job_id?: string | null;
      movement_id?: number | null;
      transfer_id?: string | null;
      doc_type?: string | null;
      doc_number?: string | null;
      job_ref?: string | null;
      captured_at?: string | null;
      note?: string | null;
    };
    if (!body.file_name || !body.image_base64 || !body.job_folder) {
      return json({ error: 'Missing required upload fields' }, 400, corsHeaders);
    }

    const rawB64 = String(body.image_base64).replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').trim();
    if (!rawB64 || rawB64.length > MAX_BASE64_CHARS) {
      return json({ error: 'Image exceeds maximum allowed size (5 MB)' }, 413, corsHeaders);
    }
    let binary: Uint8Array;
    try {
      binary = Uint8Array.from(atob(rawB64), (c) => c.charCodeAt(0));
    } catch {
      return json({ error: 'Invalid base64 image payload' }, 400, corsHeaders);
    }
    if (binary.length > MAX_IMAGE_BYTES) {
      return json({ error: 'Image exceeds maximum allowed size (5 MB)' }, 413, corsHeaders);
    }
    const imageMime = detectImageMime(binary);
    if (!imageMime) {
      return json({ error: 'Only valid JPEG, PNG, or WebP images are supported' }, 400, corsHeaders);
    }

    const journalCode = sanitizeToken(body.journal_code) || null;
    const photoCode = sanitizeToken(body.photo_code) || null;
    const clientId = body.client_id?.trim() || null;
    if (clientId && !UUID_RE.test(clientId)) {
      return json({ error: 'Invalid client_id format' }, 400, corsHeaders);
    }

    const locationId = body.location_id?.trim() || null;
    if (locationId) {
      if (!UUID_RE.test(locationId)) return json({ error: 'Invalid location_id format' }, 400, corsHeaders);
      const { data: loc } = await admin
        .from('locations')
        .select('id')
        .eq('id', locationId)
        .eq('team_id', profile.team_id)
        .maybeSingle();
      if (!loc) return json({ error: 'Location not found in your team' }, 403, corsHeaders);
      if (profile.role !== 'owner' && !profile.all_locations) {
        const { data: ml } = await admin
          .from('member_locations')
          .select('location_id')
          .eq('profile_id', profile.id)
          .eq('location_id', locationId)
          .maybeSingle();
        if (!ml) return json({ error: 'You do not have access to this location' }, 403, corsHeaders);
      }
    }

    let safeOvercamJobId: string | null = null;
    if (body.overcam_job_id?.trim()) {
      const ojId = body.overcam_job_id.trim();
      if (!UUID_RE.test(ojId)) return json({ error: 'Invalid overcam_job_id' }, 400, corsHeaders);
      const { data: oj } = await admin
        .from('overcam_jobs')
        .select('id')
        .eq('id', ojId)
        .eq('team_id', profile.team_id)
        .maybeSingle();
      if (oj) safeOvercamJobId = oj.id;
    }

    let safeTransferId: string | null = null;
    if (body.transfer_id?.trim()) {
      const trId = body.transfer_id.trim();
      if (!UUID_RE.test(trId)) return json({ error: 'Invalid transfer_id' }, 400, corsHeaders);
      const { data: trRow } = await admin
        .from('transfers')
        .select('id')
        .eq('id', trId)
        .eq('team_id', profile.team_id)
        .maybeSingle();
      if (!trRow) return json({ error: 'Transfer does not belong to your team' }, 403, corsHeaders);
      safeTransferId = trRow.id;
    }

    let safeMovementId: number | null = null;
    if (body.movement_id != null) {
      const mvNum = Number(body.movement_id);
      if (!Number.isInteger(mvNum) || mvNum <= 0) {
        return json({ error: 'Invalid movement_id' }, 400, corsHeaders);
      }
      const { data: mvRow } = await admin
        .from('movements')
        .select('id')
        .eq('id', mvNum)
        .eq('team_id', profile.team_id)
        .maybeSingle();
      if (!mvRow) return json({ error: 'Movement does not belong to your team' }, 403, corsHeaders);
      safeMovementId = mvRow.id;
    }

    const effectiveNote = sessionCheck.isWeb ? appendWebNote(body.note) : (body.note || null);

    // 1. Server-side idempotency by client_id: never duplicate uploaded Drive files on retry.
    if (clientId) {
      const { data: existingMedia } = await admin
        .from('drive_media')
        .select('drive_file_id, drive_folder_url, drive_web_view_link, upload_status, photo_code')
        .eq('client_id', clientId)
        .eq('team_id', profile.team_id)
        .maybeSingle();

      if (existingMedia?.upload_status === 'uploaded' && existingMedia.drive_file_id) {
        return json(
          {
            ok: true,
            duplicate: true,
            file_id: existingMedia.drive_file_id,
            web_view_link: existingMedia.drive_web_view_link ?? null,
            folder_url: existingMedia.drive_folder_url ?? null,
            drive_file_id: existingMedia.drive_file_id,
            drive_web_view_link: existingMedia.drive_web_view_link ?? null,
            drive_folder_url: existingMedia.drive_folder_url ?? null,
            photo_code: existingMedia.photo_code ?? photoCode,
          },
          200,
          corsHeaders,
        );
      }
    }

    const { data: conn } = await admin
      .from('team_drive_connections')
      .select('encrypted_refresh_token, root_folder_id')
      .eq('team_id', profile.team_id)
      .maybeSingle();

    if (!conn) {
      if (clientId) {
        await admin.from('drive_media').upsert(
          {
            client_id: clientId,
            team_id: profile.team_id,
            location_id: locationId,
            journal_code: journalCode,
            photo_code: photoCode,
            category: body.category || 'journal',
            direction: (body.direction || 'JOURNAL').toUpperCase(),
            phase: body.phase || 'doc',
            customer_name: body.customer_name || null,
            container_number: body.container_number || null,
            truck_plate: body.truck_plate || null,
            item_name: body.item_name || null,
            qty: body.qty ?? null,
            unit: body.unit || null,
            overcam_job_id: safeOvercamJobId,
            movement_id: safeMovementId,
            transfer_id: safeTransferId,
            doc_type: body.doc_type || null,
            doc_number: body.doc_number || null,
            job_ref: body.job_ref || journalCode || null,
            filename: safeSegment(body.file_name, 140),
            captured_at: body.captured_at || new Date().toISOString(),
            upload_status: 'pending',
            last_error: 'drive_not_connected',
            created_by: profile.id,
            actor_name: profile.display_name || profile.user_code || 'Staff',
            note: effectiveNote,
          },
          { onConflict: 'client_id' },
        );
      }
      return json(
        {
          skipped: true,
          reason: 'Owner Google Drive is not connected',
          upload_status: 'pending',
        },
        200,
        corsHeaders,
      );
    }

    const refreshToken = await decryptToken(conn.encrypted_refresh_token);
    const accessToken = await getAccessToken(refreshToken);

    const monthId = await ensureChildFolder(accessToken, conn.root_folder_id, body.month_folder || 'General');
    const dayId = await ensureChildFolder(accessToken, monthId, body.day_folder || 'General');
    const catFolder = resolveCategoryFolder(body.category, body.job_folder);
    const parentForJob = catFolder ? await ensureChildFolder(accessToken, dayId, catFolder) : dayId;
    const jobFolderId = await ensureChildFolder(accessToken, parentForJob, body.job_folder);
    const folderUrl = `https://drive.google.com/drive/folders/${jobFolderId}`;

    const fullTextDesc = [
      photoCode ? `PhotoCode: ${photoCode}` : '',
      journalCode ? `JournalCode: ${journalCode}` : '',
      body.customer_name ? `Customer: ${body.customer_name}` : '',
      body.container_number ? `Container: ${body.container_number}` : '',
      body.truck_plate ? `Plate: ${body.truck_plate}` : '',
      body.item_name
        ? `Item: ${body.item_name}${body.qty != null ? ` (${body.qty}${body.unit ? ` ${body.unit}` : ''})` : ''}`
        : '',
      body.description?.trim() ? body.description.trim() : '',
    ]
      .filter(Boolean)
      .join(' | ');

    const cleanFilename = safeSegment(body.file_name, 140);
    const boundary = `overcam_${crypto.randomUUID().replace(/-/g, '')}`;
    const metadata = JSON.stringify({
      name: cleanFilename,
      parents: [jobFolderId],
      mimeType: imageMime,
      ...(fullTextDesc ? { description: fullTextDesc } : {}),
    });

    const head = new TextEncoder().encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
        `--${boundary}\r\nContent-Type: ${imageMime}\r\n\r\n`,
    );
    const tail = new TextEncoder().encode(`\r\n--${boundary}--`);

    const payload = new Uint8Array(head.length + binary.length + tail.length);
    payload.set(head, 0);
    payload.set(binary, head.length);
    payload.set(tail, head.length + binary.length);

    const uploadRes = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body: payload,
      },
    );
    if (!uploadRes.ok) {
      const errText = `Google Drive upload failed: ${await uploadRes.text()}`;
      if (clientId) {
        await admin
          .from('drive_media')
          .update({ upload_status: 'failed', last_error: errText.slice(0, 400), updated_at: new Date().toISOString() })
          .eq('client_id', clientId)
          .eq('team_id', profile.team_id);
      }
      return json({ error: errText }, 502, corsHeaders);
    }
    const uploaded = (await uploadRes.json()) as { id: string; webViewLink?: string };
    const webViewLink = uploaded.webViewLink ?? `https://drive.google.com/file/d/${uploaded.id}/view`;

    let savedPhotoCode = photoCode;
    if (clientId) {
      const baseRow = {
        client_id: clientId,
        team_id: profile.team_id,
        location_id: locationId,
        journal_code: journalCode,
        category: body.category || 'journal',
        direction: (body.direction || 'JOURNAL').toUpperCase(),
        phase: body.phase || 'doc',
        customer_name: body.customer_name || null,
        container_number: body.container_number || null,
        truck_plate: body.truck_plate || null,
        item_name: body.item_name || null,
        qty: body.qty ?? null,
        unit: body.unit || null,
        overcam_job_id: safeOvercamJobId,
        movement_id: safeMovementId,
        transfer_id: safeTransferId,
        doc_type: body.doc_type || null,
        doc_number: body.doc_number || null,
        job_ref: body.job_ref || journalCode || null,
        filename: cleanFilename,
        captured_at: body.captured_at || new Date().toISOString(),
        drive_file_id: uploaded.id,
        drive_folder_url: folderUrl,
        drive_web_view_link: webViewLink,
        upload_status: 'uploaded',
        last_error: null,
        created_by: profile.id,
        actor_name: profile.display_name || profile.user_code || 'Staff',
        note: effectiveNote,
        updated_at: new Date().toISOString(),
      };
      for (let attempt = 1; attempt <= 10; attempt++) {
        const tryCode =
          attempt === 1 || !savedPhotoCode
            ? savedPhotoCode
            : `${savedPhotoCode.replace(/R\d+$/, '')}R${attempt}`;
        const { error: dmErr } = await admin
          .from('drive_media')
          .upsert({ ...baseRow, photo_code: tryCode }, { onConflict: 'client_id' });
        if (!dmErr) {
          savedPhotoCode = tryCode;
          break;
        }
        if (dmErr.code !== '23505' || !savedPhotoCode) break;
      }
    }

    return json(
      {
        ok: true,
        file_id: uploaded.id,
        web_view_link: webViewLink,
        folder_id: jobFolderId,
        folder_url: folderUrl,
        drive_file_id: uploaded.id,
        drive_web_view_link: webViewLink,
        drive_folder_url: folderUrl,
        photo_code: savedPhotoCode,
      },
      200,
      corsHeaders,
    );
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500, corsHeaders);
  }
});
