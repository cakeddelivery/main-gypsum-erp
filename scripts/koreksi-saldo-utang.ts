/*
 * Koreksi saldo utang per pihak (PRATINJAU secara bawaan; --jalankan setelah `npm run backup` dan konfirmasi user). File CSV di luar repo (lihat cek:saldo-utang).
 *   npm run koreksi:saldo-utang -- --file=~/utang-28nov.csv --pihak="Nama Utama" [--utang-lama] [--reklas-bayar] [--saldo-awal-modal] [--jalankan]
 *   --reklas-bayar     supplier: sistem > target dan ada pembayaran Finance dibukukan sebagai beban → Dr 2-1100 / Cr beban itu (+ tandai terbayar di UTG)
 *   --utang-lama       supplier: sistem < target → utang lama: Dr 3-9000 Saldo Awal Ekuitas / Cr 2-1100 + UTG baru; sistem > target (sisa setelah reklas) → Dr 2-1100 / Cr 3-9000 mengurangi UTG (bila pembelian kredit baru: catat lewat Pembelian tempo)
 *   --tautkan-bayar    supplier: pembayaran yang SUDAH Dr 2-1100 (tanpa tautan) ditautkan ke UTG sebagai terbayar (tanpa jurnal)
 *   --saldo-awal-modal modal: sistem < target → pinjaman lama (Dr 3-9000 / Cr akun pinjaman) lewat fungsi Pinjaman yang ada
 *   --sinkron          SINKRON ULANG per tanggal target (tanpa --pihak = semua pihak di file): saldo sistem per tanggal target (transaksi/UTG bertanggal > target tidak dihitung) dibandingkan target, selisihnya
 *                      dikoreksi dengan satu jurnal delta SALDO-UTANG-SINKRON:<pihak>:<n> (Dr 3-9000 / Cr hutang, atau sebaliknya); koreksi lama TIDAK dihapus; idempoten; pratinjau dulu. Ringkasan ✓/✗ per pihak.
 * Semua koreksi per pihak dan per jenis; idempoten (selisih dihitung ulang, sourceId dijaga).
 */
import fs from "node:fs";
import os from "node:os";
import { PrismaClient } from "@prisma/client";
import { koreksiSaldoUtang, parseUtangCsv, sinkronSaldoUtang } from "../src/lib/saldoUtang";

const prisma = new PrismaClient();
const argv = process.argv.slice(2);
const opt = (n: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const file = opt("file")?.replace(/^~/, os.homedir());
const pihak = opt("pihak");
const sinkron = argv.includes("--sinkron");
if (!file || (!pihak && !sinkron)) throw new Error('Pakai --file=~/utang.csv --pihak="Nama" (satu pihak per jalan); --sinkron boleh tanpa --pihak (semua)');
const rp = (n: number) => `${n < 0 ? "-" : ""}Rp ${Math.abs(Math.round(n)).toLocaleString("id-ID")}`;
const day = (d: Date) => d.toISOString().slice(0, 10);
if (sinkron) {
  const apply = argv.includes("--jalankan");
  sinkronSaldoUtang(prisma, parseUtangCsv(fs.readFileSync(file, "utf8")), apply, { pihak })
    .then((hs) => {
      console.log(apply ? "SINKRON DISIMPAN:" : "SINKRON — PRATINJAU (belum disimpan):");
      for (const h of hs) {
        console.log(`\n${h.row.pihak} (${h.row.jenis}) · target ${rp(h.row.sisa)} per ${h.row.tanggal || "-"}: saldo sistem per tanggal itu ${rp(h.saldoKini)}, selisih ${rp(h.delta)}`);
        for (const t of h.susulan) console.log(`   ⚠ diinput setelah koreksi: ${t.txNumber} (${day(t.date)}) ${t.arah} ${rp(t.nominal)} · ${t.teks.slice(0, 50)}`);
        for (const t of h.setelahTarget) console.log(`   (tidak dihitung, setelah tanggal target) ${t.txNumber} (${day(t.date)}) ${t.arah} ${rp(t.nominal)}`);
        for (const w of h.peringatan.filter((x) => !x.includes("diinput SETELAH"))) console.log(`   ⚠ ${w}`);
        if (h.masalah) console.log(`   ✗ ${h.masalah}`);
        else if (h.aksi === "sudah-sesuai") console.log("   ✓ sudah sesuai target");
        else console.log(`   ${apply ? "→" : "usul →"} ${h.aksi === "tambah" ? `tambah utang ${rp(h.delta)} (Dr 3-9000 / Cr hutang)` : `kurangi utang ${rp(-h.delta)} (Dr hutang / Cr 3-9000)`}${h.kode ? ` · ${h.kode}` : ""} → saldo ${rp(h.saldoSesudah)} ${Math.abs(h.saldoSesudah - h.row.sisa) <= 500 ? "✓" : "✗"}`);
      }
      console.log("\nRINGKASAN");
      for (const h of hs) console.log(`  ${h.masalah || Math.abs(h.saldoSesudah - h.row.sisa) > 500 ? "✗" : "✓"} ${h.row.pihak.padEnd(24)} target ${rp(h.row.sisa).padStart(16)} · saldo ${rp(h.saldoSesudah).padStart(16)}${h.aksi !== "sudah-sesuai" && !apply ? "  (setelah sinkron)" : ""}`);
      if (!apply) console.log("\nBila sudah sesuai (setelah npm run backup): tambahkan --jalankan");
    })
    .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
} else
koreksiSaldoUtang(prisma, parseUtangCsv(fs.readFileSync(file, "utf8")), argv.includes("--jalankan"), { pihak: pihak!, utangLama: argv.includes("--utang-lama"), reklasBayar: argv.includes("--reklas-bayar"), saldoAwalModal: argv.includes("--saldo-awal-modal"), tautkanBayar: argv.includes("--tautkan-bayar") })
  .then(({ analisa: a, rencana, done }) => {
    console.log(argv.includes("--jalankan") ? "DISIMPAN:" : "PRATINJAU (belum disimpan):");
    console.log(`${a.row.pihak}: sistem setelah koreksi utang-awal ${rp(a.saldoSetelahKoreksi)}, target ${rp(a.row.sisa)}, selisih ${rp(a.selisih)}`);
    for (const u of a.usulan) console.log(`  usul [${u.jenis}] ${rp(u.amount)}: ${u.keterangan}`);
    console.log(`  saldo akhir bila semua usulan diterapkan: ${rp(a.saldoAkhir)} (target ${rp(a.row.sisa)}) ${Math.abs(a.saldoAkhir - a.row.sisa) <= 500 ? "✓" : "✗ masih ada yang perlu konfirmasi"}`);
    for (const r of rencana) console.log(`  → ${r.kode}: ${rp(r.amount)} · ${r.keterangan}`);
    if (!rencana.length) console.log("  Tidak ada koreksi terpilih (tambahkan flag jenis koreksi).");
    if (done.length) console.log(`  dibuat: ${done.join(", ")}`);
  })
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
