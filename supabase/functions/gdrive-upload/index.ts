// Universal Google Drive uploader for OverCam & Stock Overseee:
//   <Root>/YYYY-MM/YYYY-MM-DD/{Input,Output,Journal}/<Time>_<JournalCode>_<CustOrContainer>/<NN>-<PhotoCode>-...jpg
// Handles optional legacy fields cleanly so existing APK/Web builds stay backward-compatible.
// Staff devices authenticate with their Supabase JWT and never see the Owner's Google tokens.
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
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
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const authHeader = req.headers.get('Authorization') ?? '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '');
    if (!jwt) return json({ error: 'Not signed in' }, 401);

    const { data: userRes, error: userErr } = await admin.auth.getUser(jwt);
    if (userErr || !userRes.user) return json({ error: 'Invalid session' }, 401);

    const { data: profile, error: profErr } = await admin
      .from('profiles')
      .select('id, team_id, role, is_active, display_name, user_code')
      .eq('id', userRes.user.id)
      .single();
    if (profErr || !profile || !profile.is_active || !profile.team_id) {
      return json({ error: 'Account has no active team' }, 403);
    }
    if (!['owner', 'oversee', 'staff'].includes(profile.role)) {
      return json({ error: 'Your role cannot upload photos' }, 403);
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
      return json({ error: 'Missing required upload fields' }, 400);
    }

    const journalCode = sanitizeToken(body.journal_code) || null;
    const photoCode = sanitizeToken(body.photo_code) || null;
    const clientId = body.client_id?.trim() || null;

    // 1. Server-side idempotency by client_id: never duplicate uploaded Drive files on retry.
    if (clientId) {
      const { data: existingMedia } = await admin
        .from('drive_media')
        .select('drive_file_id, drive_folder_url, drive_web_view_link, upload_status, photo_code')
        .eq('client_id', clientId)
        .eq('team_id', profile.team_id)
        .maybeSingle();

      if (existingMedia?.upload_status === 'uploaded' && existingMedia.drive_file_id) {
        return json({
          ok: true,
          duplicate: true,
          file_id: existingMedia.drive_file_id,
          web_view_link: existingMedia.drive_web_view_link ?? null,
          folder_url: existingMedia.drive_folder_url ?? null,
          drive_file_id: existingMedia.drive_file_id,
          drive_web_view_link: existingMedia.drive_web_view_link ?? null,
          drive_folder_url: existingMedia.drive_folder_url ?? null,
          photo_code: existingMedia.photo_code ?? photoCode,
        });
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
            location_id: body.location_id ?? null,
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
            overcam_job_id: body.overcam_job_id ?? null,
            movement_id: body.movement_id ?? null,
            transfer_id: body.transfer_id ?? null,
            doc_type: body.doc_type || null,
            doc_number: body.doc_number || null,
            job_ref: body.job_ref || journalCode || null,
            filename: safeSegment(body.file_name, 140),
            captured_at: body.captured_at || new Date().toISOString(),
            upload_status: 'pending',
            last_error: 'drive_not_connected',
            created_by: profile.id,
            actor_name: profile.display_name || profile.user_code || 'Staff',
            note: body.note || null,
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
      mimeType: 'image/jpeg',
      ...(fullTextDesc ? { description: fullTextDesc } : {}),
    });

    const binary = Uint8Array.from(atob(body.image_base64), (c) => c.charCodeAt(0));
    const head = new TextEncoder().encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
        `--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`,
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
      return json({ error: errText }, 502);
    }
    const uploaded = (await uploadRes.json()) as { id: string; webViewLink?: string };
    const webViewLink = uploaded.webViewLink ?? `https://drive.google.com/file/d/${uploaded.id}/view`;

    let savedPhotoCode = photoCode;
    if (clientId) {
      const baseRow = {
        client_id: clientId,
        team_id: profile.team_id,
        location_id: body.location_id ?? null,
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
        overcam_job_id: body.overcam_job_id ?? null,
        movement_id: body.movement_id ?? null,
        transfer_id: body.transfer_id ?? null,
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
        note: body.note || null,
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

    return json({
      ok: true,
      file_id: uploaded.id,
      web_view_link: webViewLink,
      folder_id: jobFolderId,
      folder_url: folderUrl,
      drive_file_id: uploaded.id,
      drive_web_view_link: webViewLink,
      drive_folder_url: folderUrl,
      photo_code: savedPhotoCode,
    });
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
