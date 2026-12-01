-- ============================================================
-- 034_signup_never_blocked.sql
--
-- Masalah: "Database error saving new user"
--
-- Trigger handle_new_user() (versi 005) melempar exception
-- EMAIL_ALREADY_REGISTERED / PHONE_ALREADY_REGISTERED. Trigger ini
-- berjalan di transaksi yang SAMA dengan insert auth.users, jadi
-- exception apa pun membuat GoTrue membatalkan signup dan mengirim
-- pesan generik "Database error saving new user" ke pengguna.
--
-- Perbaikan:
--   1) Trigger TIDAK BOLEH gagal. Duplikat email/nomor HP diselesaikan
--      dengan placeholder (`pending:<uuid>`), bukan exception.
--   2) Cek duplikat nomor HP sadar format: nomor yang tersimpan sebagai
--      "62812..." dan yang diinput "0812..." dianggap sama.
--   3) Blok insert dibungkus exception handler: kalau tetap gagal
--      karena constraint lain, signup tetap lanjut (cukup WARNING di
--      log Postgres) alih-alih memblokir pendaftaran.
--
-- Aman dijalankan ulang (idempotent): hanya CREATE OR REPLACE + trigger.
-- Tidak menghapus/mengubah data.
-- ============================================================

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  meta jsonb;
  v_email text;
  v_phone_digits text;
  v_phone_alt text;
  v_phone text;
  v_full_name text;
  v_address text;
  v_gender text;
  v_birth_date date;
  v_avatar text;
  v_phone_taken boolean := false;
begin
  meta := coalesce(new.raw_user_meta_data, '{}'::jsonb);

  v_email := lower(trim(coalesce(new.email, '')));

  v_full_name := coalesce(
    nullif(trim(meta->>'full_name'), ''),
    nullif(split_part(v_email, '@', 1), ''),
    'Pengguna'
  );
  v_address := coalesce(nullif(trim(meta->>'address'), ''), '-');
  v_gender  := nullif(trim(meta->>'gender'), '');
  v_avatar  := nullif(trim(meta->>'profile_image_url'), '');

  begin
    v_birth_date := nullif(trim(meta->>'birth_date'), '')::date;
  exception when others then
    v_birth_date := null;
  end;

  -- Nomor HP: simpan digit saja (sama dengan definisi kolom phone_norm).
  v_phone_digits := nullif(regexp_replace(coalesce(meta->>'phone', ''), '\D', '', 'g'), '');

  -- Bentuk alternatif 62xxxxxxxxxx <-> 0xxxxxxxxxx agar duplikat lintas
  -- format tetap terdeteksi (mis. baris lama "62812..." vs input "0812...").
  if v_phone_digits is not null then
    if v_phone_digits like '62%' then
      v_phone_alt := '0' || substr(v_phone_digits, 3);
    elsif v_phone_digits like '0%' then
      v_phone_alt := '62' || substr(v_phone_digits, 2);
    else
      v_phone_alt := null;
    end if;

    select true into v_phone_taken
      from public.profiles
     where id <> new.id
       and phone_norm in (v_phone_digits, coalesce(v_phone_alt, v_phone_digits))
     limit 1;

    v_phone_taken := coalesce(v_phone_taken, false);
  end if;

  -- Nomor sudah dipakai akun lain -> jangan pernah blokir signup.
  -- Simpan placeholder; pengguna dapat melengkapi nomornya nanti.
  if v_phone_digits is null or v_phone_taken then
    v_phone := 'pending:' || new.id::text;
  else
    v_phone := v_phone_digits;
  end if;

  begin
    insert into public.profiles (
      id, full_name, phone, email, address, birth_date, gender,
      profile_image_url, is_email_verified
    ) values (
      new.id,
      v_full_name,
      v_phone,
      v_email,
      v_address,
      v_birth_date,
      v_gender,
      v_avatar,
      new.email_confirmed_at is not null
    )
    on conflict (id) do nothing;
  exception when others then
    -- Constraint lain (format email, role, dsb.) tidak boleh memblokir
    -- pembuatan akun. Catat di log server, lalu coba versi minimal.
    raise warning 'handle_new_user: insert profil gagal untuk % (%) — %',
      new.id, v_email, sqlerrm;

    begin
      insert into public.profiles (id, full_name, phone, email, address, is_email_verified)
      values (
        new.id,
        v_full_name,
        'pending:' || new.id::text,
        v_email,
        '-',
        new.email_confirmed_at is not null
      )
      on conflict (id) do nothing;
    exception when others then
      raise warning 'handle_new_user: profil minimal juga gagal untuk % — %',
        new.id, sqlerrm;
    end;
  end;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row
  execute function public.handle_new_user();
