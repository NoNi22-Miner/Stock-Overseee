// Uploads stamped OverCam job photos into the Stock Oversee Owner's Google Drive:
//   OverCam Reports / YYYY-MM / YYYY-MM-DD / <JobFolderName> / <fileName>
// Staff phones authenticate with their own Supabase JWT and NEVER see the Owner's Google tokens.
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

function safeSegment(name: string): string {
  return name.replace(/[\\/:*?"<>|']/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90) || 'OverCam';
}

async function ensureChildFolder(accessToken: string, parentId: string, name: string): Promise<string> {
  const clean = safeSegment(name);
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
      .select('id, team_id, role, is_active')
      .eq('id', userRes.user.id)
      .single();
    if (profErr || !profile || !profile.is_active || !profile.team_id) {
      return json({ error: 'Account has no active team' }, 403);
    }
    if (!['owner', 'oversee', 'staff'].includes(profile.role)) {
      return json({ error: 'Your role cannot upload OverCam photos' }, 403);
    }

    const { data: conn } = await admin
      .from('team_drive_connections')
      .select('encrypted_refresh_token, root_folder_id')
      .eq('team_id', profile.team_id)
      .maybeSingle();
    if (!conn) {
      return json({ skipped: true, reason: 'Owner Google Drive is not connected' }, 200);
    }

    const body = (await req.json()) as {
      month_folder: string; // e.g. '2026-12'
      day_folder: string;   // e.g. '2026-12-07'
      job_folder: string;   // e.g. '14-14_MUAT_PT-Maju-Jaya_JOB-101'
      file_name: string;    // e.g. '01_BEGIN-MUAT_14-14.jpg'
      image_base64: string; // JPEG base64 (without data URI prefix)
    };
    if (!body.file_name || !body.image_base64 || !body.job_folder) {
      return json({ error: 'Missing required upload fields' }, 400);
    }

    const refreshToken = await decryptToken(conn.encrypted_refresh_token);
    const accessToken = await getAccessToken(refreshToken);

    const monthId = await ensureChildFolder(accessToken, conn.root_folder_id, body.month_folder || 'General');
    const dayId = await ensureChildFolder(accessToken, monthId, body.day_folder || 'General');
    const jobFolderId = await ensureChildFolder(accessToken, dayId, body.job_folder);

    const boundary = `overcam_${crypto.randomUUID().replace(/-/g, '')}`;
    const metadata = JSON.stringify({
      name: safeSegment(body.file_name),
      parents: [jobFolderId],
      mimeType: 'image/jpeg',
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
      return json({ error: `Google Drive upload failed: ${await uploadRes.text()}` }, 502);
    }
    const uploaded = (await uploadRes.json()) as { id: string; webViewLink?: string };

    return json({
      ok: true,
      file_id: uploaded.id,
      web_view_link: uploaded.webViewLink ?? null,
      folder_id: jobFolderId,
      folder_url: `https://drive.google.com/drive/folders/${jobFolderId}`,
    });
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
