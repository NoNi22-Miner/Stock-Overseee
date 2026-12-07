# OverCam Companion & Owner Google Drive Setup

OverCam connects to the same Supabase project as **Stock Overseee** and adds:
1. A dedicated **OverCam companion device slot** per Owner, Staff, and Oversee account (`bound_camera_device_key`).
2. Team-wide **Timemark settings** (`teams.stamp_language`, `teams.stamp_config` for custom PT name, subtitle, toggles, position).
3. An independent **`stock_shortages`** reminder table so `stock_levels.qty` never drops below `0`.
4. **Owner Google Drive backup** via two Supabase Edge Functions (`gdrive-auth` and `gdrive-upload`) so staff phones never hold the Owner's Google credentials.

---

## Step 1 — Apply the SQL Migration

Apply [`supabase/migrations/20261207000000_overcam_companion.sql`](../supabase/migrations/20261207000000_overcam_companion.sql) in the Supabase SQL Editor (or with `supabase db push`).

---

## Step 2 — Create Google OAuth Credentials (One-Time, 5 Minutes)

1. Open [Google Cloud Console](https://console.cloud.google.com/) → select or create a project.
2. Enable the **Google Drive API** (*APIs & Services → Library → Google Drive API → Enable*).
3. Configure the **OAuth consent screen** (External, add the Owner's Gmail under *Test users* if in testing mode) with scope:
   - `https://www.googleapis.com/auth/drive.file` *(least privilege: OverCam can ONLY access the `OverCam Reports` folder it creates — never your personal Drive files).*
   - `https://www.googleapis.com/auth/userinfo.email`
4. Create an **OAuth Client ID** (Web Application or Android/Custom Scheme depending on your redirect flow):
   - Add the OverCam redirect URI: `overcam://gdrive-callback` (or your Expo Auth proxy URI).
5. Copy the **Client ID** and **Client Secret**.

---

## Step 3 — Set Supabase Edge Function Secrets & Deploy

```bash
# Generate a strong 32-byte random encryption key for storing the Owner's refresh token at rest
openssl rand -base64 32

supabase secrets set \
  GOOGLE_CLIENT_ID="your-google-client-id.apps.googleusercontent.com" \
  GOOGLE_CLIENT_SECRET="your-google-client-secret" \
  GDRIVE_TOKEN_KEY="your-random-32-byte-secret"

supabase functions deploy gdrive-auth
supabase functions deploy gdrive-upload
```

---

## Step 4 — Connect Once as the Stock Oversee Owner

1. Sign in to **OverCam** using the **Stock Oversee Owner** account.
2. Open **Settings → Owner Google Drive → Connect Google Drive**.
3. Sign in with the Owner's Google account and approve `drive.file`.
4. All finished **Muat (Loading)** and **Bongkar (Unloading)** jobs from every Staff phone in your team will automatically upload into:
   ```text
   OverCam Reports/
     └── YYYY-MM/
         └── YYYY-MM-DD/
             └── HH-MM_MUAT_CustomerName_JOB-REF/
                 ├── 01_BEGIN-MUAT_14-14.jpg
                 ├── 02_ITEM1_OUT_IT-0104_20pcs_14-21.jpg
                 └── 03_FINISH-MUAT_14-32.jpg
   ```
