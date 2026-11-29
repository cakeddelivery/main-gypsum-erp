#!/usr/bin/env bash
# Backup database (pg_dump format custom) ke ./backups; dump disimpan BACKUP_DUMP_DAYS hari (bawaan 14).
# Foto bukti (tar.gz besar) hanya BACKUP_FILES_KEEP salinan terbaru (bawaan 2) dan dibuat sekali sehari.
#   BACKUP_FILES=0          lewati foto bukti sama sekali (hanya dump database)
#   BACKUP_FILES_KEEP=2     jumlah tar foto bukti yang disimpan lokal
#   BACKUP_DUMP_DAYS=14     lama dump database disimpan lokal (hari)
#   BACKUP_FILES_DAILY=1    tar foto bukti dibuat sekali sehari (0 = tiap backup)
#   BACKUP_MIN_FREE_MB      ruang kosong minimum tambahan (MB, bawaan 200) di atas perkiraan kebutuhan
# Disk kurang dari perkiraan → berhenti dengan pesan jelas (kode 3) sebelum menulis apa pun.
set -euo pipefail
cd "$(dirname "$0")/.."
# Muat .env bila DATABASE_URL belum ada di environment (mis. dijalankan dari cron)
if [ -z "${DATABASE_URL:-}" ] && [ -f .env ]; then set -a; . ./.env; set +a; fi
: "${DATABASE_URL:?DATABASE_URL belum diatur}"
# File backup berisi data gaji & keuangan: hanya bisa dibaca pemilik
umask 077
mkdir -p backups
chmod 700 backups
STAMP="$(date +%Y%m%d-%H%M%S)"
TODAY="$(date +%Y%m%d)"
FILE="backups/mg-erp-$STAMP.dump"
TAR="backups/mg-erp-files-$STAMP.tar.gz"
OUT="backups/offsite-$STAMP"
FILES_ON="${BACKUP_FILES:-1}"
KEEP="${BACKUP_FILES_KEEP:-2}"
DUMP_DAYS="${BACKUP_DUMP_DAYS:-14}"
DAILY="${BACKUP_FILES_DAILY:-1}"
PARTIAL=""
# Apa pun yang terjadi (gagal, ENOSPC, Ctrl+C): hapus folder offsite sementara dan file yang belum selesai
cleanup() { rc=$?; rm -rf "$OUT"; [ -z "$PARTIAL" ] || rm -f "$PARTIAL"; exit "$rc"; }
trap cleanup EXIT

# Satu backup pada satu waktu (cron + manual bersamaan menggandakan pemakaian disk)
exec 9>backups/.lock
if ! flock -n 9; then echo "Backup lain sedang berjalan, dibatalkan." >&2; exit 4; fi
# Sisa folder offsite dari backup yang gagal sebelumnya
find backups -maxdepth 1 -type d -name 'offsite-*' ! -name "offsite-$STAMP" -exec rm -rf {} + 2>/dev/null || true
# Tar foto bukti: hanya KEEP-1 terlama dibuang SEBELUM membuat yang baru (ruang dibebaskan dulu)
prune_tar() { # $1 = jumlah yang dipertahankan
  # shellcheck disable=SC2012
  { ls -1t backups/mg-erp-files-*.tar.gz 2>/dev/null || true; } | tail -n +$(( $1 + 1 )) | xargs -r rm -f
}

STORAGE="${STORAGE_DIR:-./storage/private}"
MAKE_TAR=0
if [ "$FILES_ON" != "0" ] && [ -d "$STORAGE" ]; then
  MAKE_TAR=1
  # Sekali sehari: bila tar hari ini sudah ada, lewati (dump database tetap dibuat tiap kali)
  if [ "$DAILY" != "0" ] && ls backups/mg-erp-files-"$TODAY"-*.tar.gz >/dev/null 2>&1; then MAKE_TAR=0; echo "Tar foto bukti hari ini sudah ada, dilewati (BACKUP_FILES_DAILY=0 untuk memaksa)."; fi
fi
if [ "$MAKE_TAR" = 1 ]; then prune_tar $(( KEEP > 0 ? KEEP - 1 : 0 )); else prune_tar "$KEEP"; fi

# Cek ruang kosong: dump (≈ dump terakhir, min 50 MB) + tar foto (≈ ukuran storage) + salinan offsite terenkripsi (≈ ukuran yang sama lagi)
need=$(( 50 * 1024 * 1024 ))
last="$(ls -1t backups/mg-erp-*.dump 2>/dev/null | head -n1 || true)"
[ -z "$last" ] || need=$(( $(stat -c %s "$last") * 2 ))
if [ "$MAKE_TAR" = 1 ]; then
  sz="$(du -sb "$STORAGE" | cut -f1)"
  need=$(( need + sz ))
  [ -z "${BACKUP_TELEGRAM_CHAT_ID:-}${BACKUP_RCLONE_REMOTE:-}" ] || need=$(( need + sz ))
fi
need=$(( need + ${BACKUP_MIN_FREE_MB:-200} * 1024 * 1024 ))
avail="${BACKUP_AVAIL_BYTES:-$(df --output=avail -B1 backups | tail -n1 | tr -d ' ')}"
if [ "$avail" -lt "$need" ]; then
  echo "DISK TIDAK CUKUP: tersedia $(( avail / 1048576 )) MB, perlu ± $(( need / 1048576 )) MB. Backup dibatalkan, tidak ada yang ditulis." >&2
  echo "Kosongkan ruang (npm run cek:disk menampilkan pemakaian), kurangi BACKUP_FILES_KEEP, atau BACKUP_FILES=0 untuk dump database saja." >&2
  exit 3
fi

. scripts/lib/pg-env.sh
# Password database lewat environment, bukan argumen (tidak terlihat di `ps`)
PARTIAL="$FILE"
( pg_env_from_url "$DATABASE_URL" && pg_dump --format=custom --no-owner ) > "$FILE"
PARTIAL=""
echo "Backup tersimpan: $FILE"
# Foto bukti transaksi & foto checklist laporan (tidak ada di database)
if [ "$MAKE_TAR" = 1 ]; then
  PARTIAL="$TAR"
  tar -czf "$TAR" -C "$(dirname "$STORAGE")" "$(basename "$STORAGE")"
  PARTIAL=""
  echo "Backup file bukti: $TAR"
fi
find backups -name 'mg-erp-*.dump' -mtime +"$DUMP_DAYS" -delete

# ── Kirim salinan ke luar VPS (offsite) ──────────────────────────────────────
# Bila VPS rusak, backup di folder backups/ ikut hilang. Salinan dienkripsi
# (AES-256, kunci BACKUP_PASSPHRASE) lalu dikirim ke:
#   • Telegram (BACKUP_TELEGRAM_CHAT_ID + TELEGRAM_BOT_TOKEN) — tanpa pasang apa pun
#   • rclone (BACKUP_RCLONE_REMOTE, mis. "gdrive:MainGypsumBackup") — opsional
# Gagal kirim tidak menggagalkan backup lokal, tapi keluar dengan kode 2 agar terlihat di log cron.
OFFSITE_FAIL=0
if [ -n "${BACKUP_TELEGRAM_CHAT_ID:-}${BACKUP_RCLONE_REMOTE:-}" ]; then
  if [ -z "${BACKUP_PASSPHRASE:-}" ]; then
    echo "OFFSITE DILEWATI: BACKUP_PASSPHRASE belum diisi di .env (backup tidak dikirim tanpa enkripsi)" >&2
    exit 2
  fi
  mkdir -p "$OUT"
  for f in "$FILE" "$TAR"; do
    [ -f "$f" ] || continue
    [ "$f" != "$TAR" ] || [ "$MAKE_TAR" = 1 ] || continue
    name="$(basename "$f").enc"
    # Telegram bot hanya menerima file ≤ 50 MB: yang besar dienkripsi langsung dipecah per 45 MB (tanpa file .enc utuh sementara → puncak disk lebih rendah)
    if [ "$(stat -c %s "$f")" -gt 47185920 ]; then
      openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -in "$f" | split -b 45M -d -a 2 - "$OUT/$name.part"
    else
      openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -in "$f" -out "$OUT/$name"
    fi
  done
  if [ -n "${BACKUP_TELEGRAM_CHAT_ID:-}" ]; then
    : "${TELEGRAM_BOT_TOKEN:?TELEGRAM_BOT_TOKEN belum diatur}"
    for f in "$OUT"/*; do
      # URL berisi token bot dikirim lewat config dari stdin (`-K -`), bukan
      # argumen, supaya token tidak terbaca lewat `ps`. printf = builtin bash.
      if printf 'url = "https://api.telegram.org/bot%s/sendDocument"\n' "$TELEGRAM_BOT_TOKEN" \
        | curl -K - -sS -f -o /dev/null --max-time 300 \
          -F chat_id="$BACKUP_TELEGRAM_CHAT_ID" \
          -F caption="Backup ERP Main Gypsum $STAMP ($(basename "$f"))" \
          -F document=@"$f"; then
        echo "Terkirim ke Telegram: $(basename "$f")"
      else
        echo "GAGAL kirim ke Telegram: $(basename "$f")" >&2; OFFSITE_FAIL=1
      fi
    done
  fi
  if [ -n "${BACKUP_RCLONE_REMOTE:-}" ]; then
    if command -v rclone >/dev/null 2>&1 && rclone copy "$OUT" "$BACKUP_RCLONE_REMOTE/$STAMP"; then
      echo "Tersalin ke $BACKUP_RCLONE_REMOTE/$STAMP"
      # Simpan 30 hari di remote
      rclone delete --min-age 30d "$BACKUP_RCLONE_REMOTE" >/dev/null 2>&1 || true
    else
      echo "GAGAL salin ke rclone ($BACKUP_RCLONE_REMOTE)" >&2; OFFSITE_FAIL=1
    fi
  fi
  rm -rf "$OUT"
fi
[ "$OFFSITE_FAIL" = 0 ] || exit 2
