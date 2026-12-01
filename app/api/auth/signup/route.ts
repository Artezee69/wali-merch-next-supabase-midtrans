import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { normalizePhone } from "@/lib/phone";
import { rateLimit, getClientIp } from "@/lib/rateLimit";

/**
 * Server-side signup.
 *
 * Menggunakan service role + `email_confirm: true` sehingga:
 *  - Tidak ada email verifikasi yang dikirim (rate limit email Supabase
 *    tidak akan pernah jadi masalah).
 *  - Trigger handle_new_user() membuat profil otomatis.
 *  - User langsung bisa login tanpa nunggu verifikasi.
 *
 * Keamanan:
 *  - Service role key hanya dipakai di server (tidak pernah di-client).
 *  - Rate limit per IP (10 request / 10 menit).
 *  - Password minimal 8 karakter; email + HP wajib.
 *  - Tidak mengembalikan token; client membuat session lewat
 *    `signInWithPassword` biasa (yang tidak kena rate limit email).
 */

const SIGNUP_RATE_LIMIT = { limit: 10, windowSec: 600 };

function phoneCandidatesFor(phone: string): string[] {
  const alt = phone.startsWith("62")
    ? "0" + phone.slice(2)
    : phone.startsWith("0")
    ? "62" + phone.slice(1)
    : null;
  return alt && alt !== phone ? [phone, alt] : [phone];
}

async function checkPhoneTaken(
  supabaseAdmin: ReturnType<typeof getSupabaseAdmin>,
  phoneCandidates: string[]
): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("profiles")
    .select("id")
    .in("phone_norm", phoneCandidates)
    .limit(1);
  if (error) {
    console.warn("[signup] phone pre-check failed:", error.message);
    return false;
  }
  return Boolean(data && data.length > 0);
}

async function handler(request: NextRequest) {
  const ip = getClientIp(request.headers);
  const rl = rateLimit(`signup:${ip}`, SIGNUP_RATE_LIMIT);
  if (!rl.ok) {
    return NextResponse.json(
      {
        error:
          "Terlalu banyak percobaan. Mohon tunggu beberapa menit lalu coba lagi.",
      },
      { status: 429 }
    );
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }

  const fullName = String(body?.full_name || "").trim();
  const email = String(body?.email || "").trim().toLowerCase();
  const phone = normalizePhone(body?.phone);
  const password = String(body?.password || "");
  const address = String(body?.address || "").trim();
  const birthDate = body?.birth_date ? String(body.birth_date).trim() : null;
  const gender =
    body?.gender === "male" || body?.gender === "female" || body?.gender === "other"
      ? body.gender
      : null;
  const privacyAccepted = Boolean(body?.privacy_accepted);

  if (!fullName || fullName.length < 3) {
    return NextResponse.json(
      { error: "Nama lengkap wajib diisi (minimal 3 karakter)." },
      { status: 400 }
    );
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json(
      { error: "Format email tidak valid." },
      { status: 400 }
    );
  }
  if (!phone || !/^[0-9]{8,15}$/.test(phone)) {
    return NextResponse.json(
      { error: "Nomor HP tidak valid." },
      { status: 400 }
    );
  }
  if (!password || password.length < 8) {
    return NextResponse.json(
      { error: "Kata sandi minimal 8 karakter." },
      { status: 400 }
    );
  }
  if (!address || address.length < 10) {
    return NextResponse.json(
      { error: "Alamat wajib diisi (minimal 10 karakter)." },
      { status: 400 }
    );
  }
  if (!privacyAccepted) {
    return NextResponse.json(
      { error: "Silakan setujui kebijakan privasi." },
      { status: 400 }
    );
  }

  const supabaseAdmin = getSupabaseAdmin();

  const phoneCandidates = phoneCandidatesFor(phone);
  const phoneTaken = await checkPhoneTaken(supabaseAdmin, phoneCandidates);

  const metadata: Record<string, unknown> = {
    full_name: fullName,
    phone,
    address,
  };
  if (birthDate) metadata.birth_date = birthDate;
  if (gender) metadata.gender = gender;
  metadata.privacy_accepted = true;

  const { data, error } = await supabaseAdmin.auth.admin.createUser({
    email,
    password,
    user_metadata: metadata,
    // Kunci: user langsung terkonfirmasi, tanpa email.
    email_confirm: true,
  });

  if (error) {
    const raw = error.message || "";
    const msg = raw.toLowerCase();

    if (
      (msg.includes("already") && msg.includes("registered")) ||
      msg.includes("23505") ||
      msg.includes("user_already_exists")
    ) {
      const unverified = await findUnverifiedUser(supabaseAdmin, email);
      if (unverified) {
        return NextResponse.json(
          {
            error:
              "Email ini sudah pernah didaftarkan tapi belum diverifikasi. Hubungi admin untuk mengaktifkan akun Anda.",
            code: "EMAIL_UNVERIFIED",
          },
          { status: 409 }
        );
      }
      return NextResponse.json(
        {
          error:
            "Email ini sudah terdaftar. Silakan gunakan email lain atau login.",
          code: "ALREADY_REGISTERED",
        },
        { status: 409 }
      );
    }

    // "Database error creating new user" datang dari GoTrue ketika trigger
    // profil melempar exception (mis. nomor HP duplikat pada versi trigger
    // lama). Petakan ke pesan yang bisa ditindaklanjuti pengguna.
    if (msg.includes("database error")) {
      if (phoneTaken) {
        return NextResponse.json(
          {
            error:
              "Nomor HP ini sudah digunakan akun lain. Silakan gunakan nomor HP lain.",
            code: "PHONE_ALREADY_REGISTERED",
          },
          { status: 409 }
        );
      }
      return NextResponse.json(
        {
          error:
            "Email atau nomor HP ini sudah terdaftar. Silakan gunakan data lain atau login.",
          code: "ALREADY_REGISTERED",
        },
        { status: 409 }
      );
    }

    console.error("[signup] createUser failed:", raw);
    return NextResponse.json(
      {
        error: "Gagal mendaftar. Silakan coba lagi.",
        code: "SIGNUP_FAILED",
      },
      { status: 500 }
    );
  }

  const userId = data?.user?.id;
  if (!userId) {
    return NextResponse.json({ error: "Gagal membuat akun." }, { status: 500 });
  }

  // Trigger handle_new_user() seharusnya sudah membuat profil. Kalau
  // migration terbaru belum dijalankan (atau trigger gagal), signup jangan
  // sampai meninggalkan akun tanpa profil — buat di sini sebagai cadangan.
  await ensureProfile(supabaseAdmin, userId, {
    fullName,
    email,
    phone,
    phoneCandidates,
    address,
    birthDate,
    gender,
  });

  const profile = await supabaseAdmin
    .from("profiles")
    .select("id, phone")
    .eq("id", userId)
    .maybeSingle();

  const phonePending = Boolean(profile?.data?.phone?.startsWith("pending:"));

  return NextResponse.json({
    ok: true,
    userId,
    email,
    phone,
    phonePending,
    message: phonePending
      ? "Akun berhasil dibuat. Nomor HP yang Anda input sudah digunakan akun lain; silakan lengkapi nomor Anda di halaman Profil setelah login."
      : "Akun berhasil dibuat.",
  });
}

/**
 * Cadangan: pastikan profil terbentuk untuk user yang baru dibuat.
 * Aman dijalankan ulang (cek dulu, insert hanya jika belum ada).
 */
async function ensureProfile(
  supabaseAdmin: ReturnType<typeof getSupabaseAdmin>,
  userId: string,
  data: {
    fullName: string;
    email: string;
    phone: string;
    phoneCandidates: string[];
    address: string;
    birthDate: string | null;
    gender: string | null;
  }
): Promise<void> {
  try {
    const existing = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("id", userId)
      .maybeSingle();

    if (existing.data) return;

    const taken = await checkPhoneTaken(supabaseAdmin, data.phoneCandidates);
    const phoneToStore = taken ? `pending:${userId}` : data.phone;

    const { error } = await supabaseAdmin.from("profiles").insert({
      id: userId,
      full_name: data.fullName,
      phone: phoneToStore,
      email: data.email,
      address: data.address,
      birth_date: data.birthDate,
      gender: data.gender,
      role: "customer",
      is_email_verified: true,
    });

    if (error) {
      // Jangan pernah biarkan akun tanpa profil: coba bentuk minimal.
      console.warn("[signup] fallback profile insert failed:", error.message);
      const { error: minimalErr } = await supabaseAdmin.from("profiles").insert({
        id: userId,
        full_name: data.fullName,
        phone: `pending:${userId}`,
        email: data.email,
        address: data.address || "-",
        role: "customer",
        is_email_verified: true,
      });
      if (minimalErr) {
        console.error("[signup] minimal profile insert failed:", minimalErr.message);
      }
    }
  } catch (err) {
    console.error("[signup] ensureProfile error:", (err as Error).message);
  }
}

/**
 * Cari user yang email-nya sudah terdaftar tapi belum diverifikasi
 * (sisa alur signup lama yang butuh konfirmasi email).
 */
async function findUnverifiedUser(
  supabaseAdmin: ReturnType<typeof getSupabaseAdmin>,
  email: string
): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({
      page: 1,
      perPage: 500,
    });
    if (error) return false;
    const target = email.toLowerCase();
    return (data?.users || []).some(
      (u: { email?: string | null; email_confirmed_at?: string | null }) =>
        u.email?.toLowerCase() === target && !u.email_confirmed_at
    );
  } catch {
    return false;
  }
}

export async function POST(request: NextRequest) {
  return handler(request);
}
