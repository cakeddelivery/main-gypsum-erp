#!/usr/bin/env bash
# Pemakaian disk (READ-ONLY, tidak menghapus apa pun): backups, storage, build Next, log pm2, node_modules, log sistem.
#   npm run cek:disk
cd "$(dirname "$0")/.."
echo "== Disk =="; df -h . 2>/dev/null | tail -n +1
echo; echo "== Folder proyek (terbesar dulu) =="
for d in backups storage .next .next-baru .next-lama node_modules .git; do [ -e "$d" ] && du -sh "$d" 2>/dev/null; done | sort -rh
echo; echo "== backups/ per jenis =="
for p in 'mg-erp-2*.dump' 'mg-erp-files-*.tar.gz' 'offsite-*'; do
  n=$(find backups -maxdepth 1 -name "$p" 2>/dev/null | wc -l)
  s=$(find backups -maxdepth 1 -name "$p" -print0 2>/dev/null | du -ch --files0-from=- 2>/dev/null | tail -n1 | cut -f1)
  echo "  $p: $n berkas, ${s:-0}"
done
OFF=$(find backups -maxdepth 1 -type d -name 'offsite-*' 2>/dev/null | head -n5)
[ -z "$OFF" ] || { echo "  ⚠ folder offsite-* tertinggal (sisa backup gagal; aman dihapus bila tidak ada backup berjalan):"; echo "$OFF" | sed 's/^/     /'; }
echo; echo "== backups/ berkas terbesar =="; ls -lhS backups 2>/dev/null | head -n 8
echo; echo "== storage/ per folder =="; du -sh storage/* 2>/dev/null | sort -rh | head -n 8
echo; echo "== Log pm2 =="; du -sh "${PM2_HOME:-$HOME/.pm2}/logs" 2>/dev/null || echo "  (tidak ada)"
ls -lhS "${PM2_HOME:-$HOME/.pm2}/logs" 2>/dev/null | head -n 6
echo; echo "== Log sistem =="; du -sh /var/log 2>/dev/null; du -sh /var/log/journal 2>/dev/null
echo; echo "== Cache npm =="; du -sh "$HOME/.npm" 2>/dev/null || echo "  (tidak ada)"
echo; echo "Perkiraan kebutuhan backup berikutnya: dump ≈ 2× dump terakhir + tar foto ≈ ukuran storage/ (×2 bila offsite aktif) + 200 MB."
