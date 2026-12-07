// Owner Google Drive OAuth management for OverCam:
//   - status:     any team member checks whether Owner Drive backup is connected
//   - connect:    Owner exchanges Google OAuth code (drive.file scope) and stores encrypted refresh token
//   - disconnect: Owner removes Drive backup connection
//
// Required Supabase Function Secrets:
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GDRIVE_TOKEN_KEY (32+ char random secret)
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
      // fall back to service role key
    }
  }
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
}

const admin = createClient(Deno.env.get('SUPABASE_URL')!, secretKey(), {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function deriveAesKey(): Promise<CryptoKey> {
  const raw = Deno.env.get('GDRIVE_TOKEN_KEY') || '';
  if (raw.length < 16) throw new Error('Missing GDRIVE_TOKEN_KEY secret on Supabase Edge Functions');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptToken(plaintext: string): Promise<string> {
  const key = await deriveAesKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
  const combined = new Uint8Array(iv.length + ct.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ct), iv.length);
  return btoa(String.fromCharCode(...combined));
}

async function ensureRootFolder(accessToken: string): Promise<string> {
  const q = encodeURIComponent(
    "name = 'OverCam Reports' and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
  );
  const search = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (search.ok) {
    const data = (await search.json()) as { files?: { id: string }[] };
    if (data.files?.[0]?.id) return data.files[0].id;
  }
  const create = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: 'OverCam Reports',
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });
  if (!create.ok) throw new Error(`Failed to create OverCam Reports folder: ${await create.text()}`);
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

    const body = (await req.json().catch(() => ({}))) as {
      action?: 'status' | 'connect' | 'disconnect';
      code?: string;
      redirect_uri?: string;
      code_verifier?: string;
    };

    if (body.action === 'status' || !body.action) {
      const { data: conn } = await admin
        .from('team_drive_connections')
        .select('owner_email, connected_at')
        .eq('team_id', profile.team_id)
        .maybeSingle();
      return json({
        connected: !!conn,
        owner_email: conn?.owner_email ?? null,
        connected_at: conn?.connected_at ?? null,
        client_id: Deno.env.get('GOOGLE_CLIENT_ID') ?? null,
      });
    }

    if (profile.role !== 'owner') {
      return json({ error: 'Only the Stock Oversee Owner can connect or disconnect Google Drive' }, 403);
    }

    if (body.action === 'disconnect') {
      await admin.from('team_drive_connections').delete().eq('team_id', profile.team_id);
      return json({ ok: true, connected: false });
    }

    if (body.action === 'connect') {
      const clientId = Deno.env.get('GOOGLE_CLIENT_ID');
      const clientSecret = Deno.env.get('GOOGLE_CLIENT_SECRET');
      if (!clientId || !clientSecret) {
        return json({ error: 'Google OAuth secrets (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) are not configured' }, 500);
      }
      if (!body.code || !body.redirect_uri) {
        return json({ error: 'Missing OAuth code or redirect_uri' }, 400);
      }

      const params = new URLSearchParams({
        code: body.code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: body.redirect_uri,
        grant_type: 'authorization_code',
      });
      if (body.code_verifier) params.set('code_verifier', body.code_verifier);

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });
      const tokenBody = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
        error_description?: string;
        error?: string;
      };
      if (!tokenRes.ok || !tokenBody.access_token) {
        return json({ error: tokenBody.error_description || tokenBody.error || 'Google token exchange failed' }, 400);
      }
      if (!tokenBody.refresh_token) {
        return json({ error: 'Google did not return a refresh token. Re-consent with prompt=consent & access_type=offline.' }, 400);
      }

      const infoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokenBody.access_token}` },
      });
      const info = infoRes.ok ? ((await infoRes.json()) as { email?: string }) : {};
      const ownerEmail = info.email || 'Owner Google Drive';
      const rootFolderId = await ensureRootFolder(tokenBody.access_token);
      const encrypted = await encryptToken(tokenBody.refresh_token);

      const { error: saveErr } = await admin.from('team_drive_connections').upsert({
        team_id: profile.team_id,
        owner_email: ownerEmail,
        encrypted_refresh_token: encrypted,
        root_folder_id: rootFolderId,
        connected_by: profile.id,
        connected_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      if (saveErr) return json({ error: saveErr.message }, 500);

      return json({ ok: true, connected: true, owner_email: ownerEmail, root_folder_id: rootFolderId });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
