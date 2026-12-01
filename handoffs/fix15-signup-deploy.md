# Fix #15 — Deploy signup customer

Status: DITUNDA · Service: customer-auth · Diperbarui: 2026-12-01 21:30

## Sedang dikerjakan
Menunggu user jalankan Supabase CLI di terminal untuk apply migration 034 ke DB prod.
Semua code Fix #15 sudah commit + push (`1648dfe`).

## Status terakhir
- `npx tsc --noEmit` exit 0
- `next build` sukses
- E2E Chrome/Playwright di localhost:3000/register → akun dibuat, auto-login, profile terbentuk
- Duplikat email / phone (format 0 vs 62) → 409 pesan spesifik
- 4 akun uji (cli-test-, e2e-) sudah dihapus dari DB prod via `scripts/cleanup-test-users.mjs`
- Commit `1648dfe` pushed ke `origin/main`

## Keputusan penting
- Migration 034 harus di-apply ke prod SEBELUM customer baru daftar.
  Kalau belum: code masih jalan, tapi trigger DB lama masih `raise exception`
  untuk duplikat HP → customer bisa tetap ketemu "Database error creating new user"
  kalau HP-nya bentrok. Route API + `ensureProfile()` fallback akan tetap bikin
  profil (dengan phone placeholder `pending:<uuid>`), jadi akun TETAP jadi,
  cuma nomor HP-nya belum tersimpan.

## Langkah berikutnya
1. User jalankan:
   ```
   npx -y supabase login
   npx -y supabase link vnypmrdrppzoynvsivyz
   npx -y supabase db query -f supabase/migrations/034_signup_never_blocked.sql --remote
   ```
2. Gw verifikasi trigger `handle_new_user()` udah versi baru di prod
   (cek via SQL query atau test E2E ulang).
3. Update CHANGELOG_FIXES.md Fix #15: `PENDING` → `✅ LIVE <tanggal>`.
4. Deploy ke production (Vercel / server) — `git pull` di server prod
   biar route `/api/auth/signup` ikut terdeploy.
5. Test customer asli: buka /register → isi form → sukses + auto-login.

## Jangan lakukan
- Jangan jalankan `supabase db reset` / `migrate:fresh` / `db:wipe`
  — hapus data customer.
- Jangan hapus akun customer di prod via admin panel kecuali atas izin
  eksplisit (sudah ada 4 akun uji dihapus sesi ini).
- Jangan skip `supabase link` — tanpa itu `--remote` nanya project
  tiap kali.
