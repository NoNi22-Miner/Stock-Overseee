// Extended Owner Google Drive handlers for gdrive-upload:
//   1. archive_exdata: compiles all historical movements/transfers/shortages/OverCam lines
//      for a Master Data product into year-branched folders `<Root>/eXData <YYYY>/<BranchCode>/`
//      with multi-sheet `.xlsx` workbooks + SHA-256 notarized JSON manifests.
//   2. notarize_revision: preserves the original Drive proof file and creates a `REV<n>` copy
//      (or notarized JSON revision certificate when offline/no Drive photo exists yet) and records
//      a linked row in `drive_media`.
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { buildExDataBuckets, cleanFileToken, sha256Hex, type CompiledExDataPayload } from './xlsx.ts';

export type CallerProfile = {
  id: string;
  team_id: string | null;
  role: string | null;
  is_active: boolean | null;
  display_name?: string | null;
};

export type DriveCtx = {
  admin: SupabaseClient;
  jwt: string;
  profile: CallerProfile;
  isWeb: boolean;
  corsHeaders: Record<string, string>;
  json: (body: unknown, status?: number, corsHeaders?: Record<string, string>) => Response;
  ensureChildFolder: (accessToken: string, parentId: string, name: string) => Promise<string>;
  resolveCategoryFolder: (category?: string, jobFolder?: string) => string | null;
  safeSegment: (name: string, maxLen?: number) => string;
  getTeamDriveAccess: (teamId: string) => Promise<{
    accessToken: string;
    rootFolderId: string;
    ownerEmail: string;
  } | null>;
};

function userClient(jwt: string): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL')!;
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  return createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function concatUint8(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

async function uploadMultipartToDrive(opts: {
  accessToken: string;
  parentFolderId: string;
  fileName: string;
  mimeType: string;
  contentBytes: Uint8Array;
  description?: string;
}): Promise<{ id: string; webViewLink: string | null; parents: string[] }> {
  const boundary = `overcam-exdata-${crypto.randomUUID()}`;
  const metadata = JSON.stringify({
    name: opts.fileName,
    parents: [opts.parentFolderId],
    ...(opts.description ? { description: opts.description.slice(0, 1000) } : {}),
  });

  const enc = new TextEncoder();
  const body = concatUint8([
    enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`),
    enc.encode(`--${boundary}\r\nContent-Type: ${opts.mimeType}\r\n\r\n`),
    opts.contentBytes,
    enc.encode(`\r\n--${boundary}--`),
  ]);

  const resp = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink,parents',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts.accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    },
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data?.id) {
    throw new Error(data?.error?.message || `Google Drive upload failed (HTTP ${resp.status})`);
  }
  return {
    id: String(data.id),
    webViewLink: data.webViewLink ? String(data.webViewLink) : `https://drive.google.com/file/d/${data.id}/view`,
    parents: Array.isArray(data.parents) ? data.parents.map(String) : [opts.parentFolderId],
  };
}

function localYmdForTz(tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .format(new Date())
      .replace(/-/g, '');
  } catch {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  }
}

export async function handleArchiveExData(ctx: DriveCtx, body: Record<string, unknown>): Promise<Response> {
  if (!['owner', 'oversee'].includes(ctx.profile.role ?? '')) {
    return ctx.json({ error: 'Only Owner or Oversee can archive Master Data to eXData.' }, 403, ctx.corsHeaders);
  }
  if (!ctx.profile.team_id) {
    return ctx.json({ error: 'No active team found.' }, 403, ctx.corsHeaders);
  }

  const productId = String(body.product_id ?? '').trim();
  if (!productId) {
    return ctx.json({ error: 'Missing product_id.' }, 400, ctx.corsHeaders);
  }
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : null;
  const tz = typeof body.tz === 'string' && body.tz.trim() ? body.tz.trim() : 'UTC';

  const drive = await ctx.getTeamDriveAccess(ctx.profile.team_id);
  if (!drive) {
    return ctx.json(
      {
        ok: false,
        skipped: true,
        reason: 'drive_not_connected',
        error: 'Owner Google Drive must be connected first so deleted Master Data is archived into eXData <YYYY>.',
      },
      412,
      ctx.corsHeaders,
    );
  }

  const uClient = userClient(ctx.jwt);
  const { data: compiled, error: compErr } = await uClient.rpc('compile_product_exdata_payload', {
    p_product_id: productId,
    p_reason: reason,
    p_tz: tz,
  });
  if (compErr || !compiled) {
    return ctx.json(
      { error: compErr?.message || 'Failed to compile product history for eXData archive.' },
      400,
      ctx.corsHeaders,
    );
  }

  const payload = compiled as CompiledExDataPayload;
  const buckets = await buildExDataBuckets(payload, localYmdForTz(tz));

  const folderIdCache = new Map<string, string>();
  const ensureCached = async (parentId: string, name: string): Promise<string> => {
    const key = `${parentId}::${name}`;
    const hit = folderIdCache.get(key);
    if (hit) return hit;
    const id = await ctx.ensureChildFolder(drive.accessToken, parentId, name);
    folderIdCache.set(key, id);
    return id;
  };

  const results: Record<string, unknown>[] = [];
  for (const bucket of buckets) {
    const yearFolderId = await ensureCached(drive.rootFolderId, bucket.folder_name);
    const branchFolderId = await ensureCached(yearFolderId, bucket.branch_code);
    const folderUrl = `https://drive.google.com/drive/folders/${branchFolderId}`;

    const desc = [
      `Archive: ${bucket.folder_path}`,
      `Product: ${payload.product.barcode} · ${payload.product.name}`,
      `Reason: ${reason || 'Master Data Archived'}`,
      `By: ${payload.compiled_by}`,
      `SHA256: ${bucket.sha256_hash}`,
    ].join(' | ');

    const xlsxUp = await uploadMultipartToDrive({
      accessToken: drive.accessToken,
      parentFolderId: branchFolderId,
      fileName: bucket.xlsx_filename,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      contentBytes: bucket.xlsx_bytes,
      description: desc,
    });

    const manifestBytes = new TextEncoder().encode(bucket.manifest_json);
    const manifestUp = await uploadMultipartToDrive({
      accessToken: drive.accessToken,
      parentFolderId: branchFolderId,
      fileName: bucket.manifest_filename,
      mimeType: 'application/json',
      contentBytes: manifestBytes,
      description: desc,
    });

    results.push({
      archive_year: bucket.archive_year,
      branch_code: bucket.branch_code,
      folder_name: bucket.folder_name,
      folder_path: bucket.folder_path,
      xlsx_filename: bucket.xlsx_filename,
      manifest_filename: bucket.manifest_filename,
      row_count: bucket.row_count,
      summary_json: bucket.summary_json,
      sha256_hash: bucket.sha256_hash,
      drive_folder_id: branchFolderId,
      drive_folder_url: folderUrl,
      drive_file_id: xlsxUp.id,
      drive_file_url: xlsxUp.webViewLink,
      manifest_file_id: manifestUp.id,
      manifest_file_url: manifestUp.webViewLink,
      status: 'uploaded',
    });
  }

  return ctx.json(
    {
      ok: true,
      archives: results,
      primary_folder_url: results[0]?.drive_folder_url ?? null,
      primary_file_url: results[0]?.drive_file_url ?? null,
    },
    200,
    ctx.corsHeaders,
  );
}

export async function handleNotarizeRevision(ctx: DriveCtx, body: Record<string, unknown>): Promise<Response> {
  if (!['owner', 'oversee'].includes(ctx.profile.role ?? '')) {
    return ctx.json({ error: 'Only Owner or Oversee can notarize a Drive revision.' }, 403, ctx.corsHeaders);
  }
  if (!ctx.profile.team_id) {
    return ctx.json({ error: 'No active team found.' }, 403, ctx.corsHeaders);
  }

  const revCode = String(body.rev_code ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '');
  if (!revCode) {
    return ctx.json({ error: 'Missing rev_code.' }, 400, ctx.corsHeaders);
  }

  // Idempotency check: reuse existing uploaded Drive media row if this revision code was already synced.
  const { data: existingMedia } = await ctx.admin
    .from('drive_media')
    .select('id, drive_file_id, drive_folder_url, drive_web_view_link, filename')
    .eq('team_id', ctx.profile.team_id)
    .eq('photo_code', revCode)
    .eq('upload_status', 'uploaded')
    .not('drive_file_id', 'is', null)
    .maybeSingle();

  if (existingMedia?.drive_file_id) {
    return ctx.json(
      {
        ok: true,
        duplicate: true,
        rev_code: revCode,
        file_id: existingMedia.drive_file_id,
        drive_file_id: existingMedia.drive_file_id,
        web_view_link: existingMedia.drive_web_view_link,
        drive_web_view_link: existingMedia.drive_web_view_link,
        folder_url: existingMedia.drive_folder_url,
        drive_folder_url: existingMedia.drive_folder_url,
        filename: existingMedia.filename,
      },
      200,
      ctx.corsHeaders,
    );
  }

  const drive = await ctx.getTeamDriveAccess(ctx.profile.team_id);
  if (!drive) {
    return ctx.json({ ok: false, skipped: true, reason: 'drive_not_connected' }, 200, ctx.corsHeaders);
  }

  const revNumber = Math.max(1, Number(body.rev_number ?? body.item_rev_count ?? body.job_rev_count ?? 1) || 1);
  const origFileId = typeof body.original_drive_file_id === 'string' && body.original_drive_file_id.trim()
    ? body.original_drive_file_id.trim()
    : null;
  const journalCode = typeof body.journal_code === 'string' ? body.journal_code.trim().toUpperCase() : null;
  const origPhotoCode = typeof body.orig_photo_code === 'string' ? body.orig_photo_code.trim().toUpperCase() : null;
  const revisedItemName = typeof body.revised_item_name === 'string' ? body.revised_item_name.trim() : `Item [REV${revNumber}]`;
  const customerName = typeof body.customer_name === 'string' ? body.customer_name.trim() : null;
  const containerNumber = typeof body.container_number === 'string' ? body.container_number.trim() : null;
  const truckPlate = typeof body.truck_plate === 'string' ? body.truck_plate.trim() : null;
  const direction = String(body.action ?? body.direction ?? 'ADJUST').toUpperCase();
  const reason = typeof body.reason === 'string' ? body.reason.trim() : 'Notarized Revision';
  const qty = body.qty != null ? Number(body.qty) : null;
  const unit = typeof body.unit === 'string' ? body.unit.trim() : null;
  const overcamJobId = typeof body.overcam_job_id === 'string' && body.overcam_job_id.trim()
    ? body.overcam_job_id.trim()
    : null;
  const locationId = typeof body.location_id === 'string' && body.location_id.trim()
    ? body.location_id.trim()
    : null;
  const category = typeof body.category === 'string' && body.category.trim() ? body.category.trim() : 'journal';
  const notarizedId = typeof body.notarized_revision_id === 'string' && body.notarized_revision_id.trim()
    ? body.notarized_revision_id.trim()
    : crypto.randomUUID();

  const itemTok = cleanFileToken(revisedItemName, `ItemREV${revNumber}`, 32);
  const partyTok = cleanFileToken(containerNumber || customerName || 'General', 'General', 24);
  const qtyTok = qty != null && Number.isFinite(qty) && qty > 0
    ? `${Number.isInteger(qty) ? qty : qty.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}${cleanFileToken(unit, '', 10)}`
    : 'REV';

  const description = [
    `PhotoCode: ${revCode}`,
    journalCode ? `JournalCode: ${journalCode}` : '',
    origPhotoCode ? `OriginalCode: ${origPhotoCode}` : '',
    `Revision: REV${revNumber}`,
    `Item: ${revisedItemName}${qty != null ? ` (${qty}${unit ? ' ' + unit : ''})` : ''}`,
    customerName ? `Customer: ${customerName}` : '',
    containerNumber ? `Container: ${containerNumber}` : '',
    truckPlate ? `Plate: ${truckPlate}` : '',
    `Reason: ${reason}`,
    `RevisedBy: ${ctx.profile.display_name || 'Supervisor'}${ctx.isWeb ? ' (WEB)' : ''}`,
    typeof body.sha256_hash === 'string' && body.sha256_hash ? `NotarizedHash: ${body.sha256_hash}` : '',
  ]
    .filter(Boolean)
    .join(' | ');

  let uploadedId = '';
  let webViewLink: string | null = null;
  let folderUrl: string | null = typeof body.drive_folder_url === 'string' ? body.drive_folder_url : null;
  let finalFilename = '';

  if (origFileId) {
    // Copy original Drive file in place so the original stays untouched while the copy carries REV<n> in both Code & Name.
    const metaResp = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(origFileId)}?fields=id,parents`,
      { headers: { Authorization: `Bearer ${drive.accessToken}` } },
    );
    const metaJson = await metaResp.json().catch(() => ({}));
    const parents: string[] = Array.isArray(metaJson?.parents) ? metaJson.parents.map(String) : [];
    finalFilename = `REV${revNumber}-${revCode}-${direction}-${partyTok}-${itemTok}-${qtyTok}.jpg`;

    const copyPayload: Record<string, unknown> = {
      name: finalFilename,
      description: description.slice(0, 1000),
    };
    if (parents.length) {
      copyPayload.parents = parents;
      if (!folderUrl) folderUrl = `https://drive.google.com/drive/folders/${parents[0]}`;
    }

    const copyResp = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(origFileId)}/copy?fields=id,webViewLink,parents`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${drive.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(copyPayload),
      },
    );
    const copyData = await copyResp.json().catch(() => ({}));
    if (copyResp.ok && copyData?.id) {
      uploadedId = String(copyData.id);
      webViewLink = copyData.webViewLink
        ? String(copyData.webViewLink)
        : `https://drive.google.com/file/d/${uploadedId}/view`;
      if (!folderUrl && Array.isArray(copyData.parents) && copyData.parents[0]) {
        folderUrl = `https://drive.google.com/drive/folders/${copyData.parents[0]}`;
      }
    }
  }

  if (!uploadedId) {
    // Fallback / metadata-only revision certificate in Journal / job folder
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const monthFolder = typeof body.month_folder === 'string' && body.month_folder.trim()
      ? body.month_folder.trim()
      : `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}`;
    const dayFolder = typeof body.day_folder === 'string' && body.day_folder.trim()
      ? body.day_folder.trim()
      : `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
    const jobFolder = ctx.safeSegment(
      typeof body.job_folder === 'string' && body.job_folder.trim()
        ? body.job_folder.trim()
        : `${revCode}_${partyTok}`,
    );

    const monthId = await ctx.ensureChildFolder(drive.accessToken, drive.rootFolderId, monthFolder);
    const dayId = await ctx.ensureChildFolder(drive.accessToken, monthId, dayFolder);
    const catName = ctx.resolveCategoryFolder(category, jobFolder);
    const parentForJob = catName ? await ctx.ensureChildFolder(drive.accessToken, dayId, catName) : dayId;
    const jobFolderId = await ctx.ensureChildFolder(drive.accessToken, parentForJob, jobFolder);
    if (!folderUrl) folderUrl = `https://drive.google.com/drive/folders/${jobFolderId}`;

    finalFilename = `REV${revNumber}-${revCode}-${direction}-${partyTok}-${itemTok}.json`;
    const certPayload = {
      notarized_revision_id: notarizedId,
      rev_code: revCode,
      rev_number: revNumber,
      journal_code: journalCode,
      original_photo_code: origPhotoCode,
      revised_item_name: revisedItemName,
      qty,
      unit,
      customer_name: customerName,
      container_number: containerNumber,
      truck_plate: truckPlate,
      reason,
      revised_by: ctx.profile.display_name || 'Supervisor',
      is_web: ctx.isWeb,
      sha256_hash: body.sha256_hash ?? (await sha256Hex(`${revCode}:${reason}:${revisedItemName}`)),
      recorded_at: now.toISOString(),
    };
    const up = await uploadMultipartToDrive({
      accessToken: drive.accessToken,
      parentFolderId: jobFolderId,
      fileName: finalFilename,
      mimeType: 'application/json',
      contentBytes: new TextEncoder().encode(JSON.stringify(certPayload, null, 2)),
      description,
    });
    uploadedId = up.id;
    webViewLink = up.webViewLink;
  }

  const uClient = userClient(ctx.jwt);
  await uClient.rpc('record_notarized_drive_media', {
    p_client_id: notarizedId,
    p_location_id: locationId,
    p_journal_code: journalCode,
    p_photo_code: revCode,
    p_parent_photo_code: origPhotoCode,
    p_rev_number: revNumber,
    p_rev_reason: reason,
    p_category: category,
    p_direction: direction === 'IN' || direction === 'OUT' ? direction : 'ADJUST',
    p_phase: body.phase === 'begin' || body.phase === 'finish' ? body.phase : 'item',
    p_customer_name: customerName,
    p_container_number: containerNumber,
    p_truck_plate: truckPlate,
    p_item_name: revisedItemName,
    p_qty: qty,
    p_unit: unit,
    p_overcam_job_id: overcamJobId,
    p_filename: finalFilename,
    p_drive_file_id: uploadedId,
    p_drive_folder_url: folderUrl,
    p_drive_web_view_link: webViewLink,
  });

  return ctx.json(
    {
      ok: true,
      rev_code: revCode,
      rev_number: revNumber,
      file_id: uploadedId,
      drive_file_id: uploadedId,
      web_view_link: webViewLink,
      drive_web_view_link: webViewLink,
      folder_url: folderUrl,
      drive_folder_url: folderUrl,
      filename: finalFilename,
    },
    200,
    ctx.corsHeaders,
  );
}
