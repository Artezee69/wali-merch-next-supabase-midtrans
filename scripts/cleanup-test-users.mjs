// Membersihkan akun pengguna UJI yang dibuat oleh sesi E2E/Claude
// tanggal 2026-12-01 (prefix email "cli-test-" dan "e2e-").
//
// Jalankan:
//   node scripts/cleanup-test-users.mjs
//
// Aman: hanya menghapus user yang email-nya mulai dengan prefix di atas.
// Data profil/customer lain tidak tersentuh.

import { createClient } from "@supabase/supabase-js";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!URL || !SERVICE_ROLE) {
  console.error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY belum di-set");
  process.exit(1);
}

const supabase = createClient(URL, SERVICE_ROLE, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const PREFIXES = ["cli-test-", "e2e-"];

// Ambil semua user, cari yang prefix-nya cocok
const { data, error } = await supabase.auth.admin.listUsers({
  page: 1,
  perPage: 500,
});

if (error) {
  console.error("Gagal ambil daftar user:", error.message);
  process.exit(1);
}

const toDelete = (data?.users || []).filter((u) =>
  PREFIXES.some((p) => u.email?.toLowerCase().startsWith(p))
);

if (toDelete.length === 0) {
  console.log("Tidak ada akun uji yang perlu dibersihkan.");
  process.exit(0);
}

for (const u of toDelete) {
  const { error: delErr } = await supabase.auth.admin.deleteUser(u.id);
  console.log(
    `${delErr ? "FAIL" : "OK"}  ${u.id}  ${u.email}`
  );
  if (delErr) console.error("   ", delErr.message);
}

console.log(`\nSelesai: ${toDelete.length} akun uji dihapus.`);
