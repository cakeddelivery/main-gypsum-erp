/*
 * Utang supplier yang dicatat Dr persediaan tanpa stok masuk (kemungkinan saldo utang awal yang barangnya sudah ada di stok awal CUTOVER).
 * PRATINJAU secara bawaan; tidak ada yang berubah tanpa opsi koreksi DAN --jalankan (jalankan `npm run backup` dulu). HANYA setelah user mengonfirmasi data utangnya.
 *   npm run koreksi:utang-awal                                   -> rincian utang, angsuran bertaut UTG, utang tanpa catatan
 *   npm run koreksi:utang-awal -- --utang-awal=ekuitas           -> pratinjau: per jurnal utang Dr 3-9000 Saldo Awal Ekuitas / Cr persediaan
 *   npm run koreksi:utang-awal -- --angsuran=ya                  -> pratinjau: pembayaran Finance ke supplier ber-UTG yang mendebit persediaan: bertanggal SEBELUM UTG → Dr 3-9000 Ekuitas Saldo Awal / Cr persediaan (UTG tidak dikurangi); pada/sesudah tanggal UTG → Dr 2-1100 / Cr persediaan + tandai terbayar di UTG
 *   --tanpa-catatan=TRX-0031,TRX-0211|semua                      -> pembayaran utang lama TANPA UTG yang mendebit persediaan: Dr 3-9000 / Cr persediaan (hanya yang dipilih)
 *   --utg=UTG-0005,JU-0090  --kecuali=JU-0223,TRX-0026           -> pilih / kecualikan baris menurut nomor UTG, nomor jurnal, atau nomor transaksi
 *   ... --jalankan                                               -> menyimpan
 * Pratinjau memuat DAMPAK ke selisih rekon persediaan per akun (sebelum/sesudah, dihitung di transaksi percobaan yang dibatalkan) dan peringatan per baris
 * bila stok masuknya sudah ada (UTG) atau transaksi Finance tidak punya selisih di rekon (kredit 1-1401 bisa membuat persediaan KURANG dari stok).
 * Finance serupa TANPA UTG ("utang tanpa catatan") hanya ditampilkan, kecuali dipilih lewat --tanpa-catatan.
 */
import { PrismaClient } from "@prisma/client";
import { koreksiUtangAwal, type UtangAwalOpsi } from "../src/lib/utangAwal";

const prisma = new PrismaClient();
const argv = process.argv.slice(2);
const opt = (n: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const apply = argv.includes("--jalankan");
const ua = opt("utang-awal");
const ang = opt("angsuran");
if (ua && ua !== "ekuitas") throw new Error("--utang-awal: ekuitas");
if (ang && ang !== "ya") throw new Error("--angsuran: ya");
const list = (n: string) => opt(n)?.split(",").map((x) => x.trim()).filter(Boolean);
const tc = opt("tanpa-catatan");
const o: UtangAwalOpsi = { utangAwal: ua as UtangAwalOpsi["utangAwal"], angsuran: ang as UtangAwalOpsi["angsuran"], tanpaCatatan: tc === "semua" ? "semua" : tc ? list("tanpa-catatan") : undefined, utg: list("utg"), kecuali: list("kecuali") };
const rp = (n: number) => `Rp ${Math.round(n).toLocaleString("id-ID")}`;
const day = (d: Date) => d.toISOString().slice(0, 10);
koreksiUtangAwal(prisma, apply, o)
  .then(({ plan, lines, journals, dampak }) => {
    console.log(apply ? "DISIMPAN:" : "PRATINJAU (belum disimpan):");
    console.log(`\nUTANG Dr persediaan (${plan.utang.length}), total ${rp(plan.totalUtang)}:`);
    for (const u of plan.utang) console.log(`   ${u.number} ${u.journalNumber} (${day(u.date)}) ${u.supplier ?? u.vendor}: ${rp(u.nominalPersediaan)} di ${u.akun} · utang ${rp(u.amount)} terbayar ${rp(u.paid)}${u.stokTerkait ? ` · stok masuk terkait ${rp(u.stokTerkait)}${u.stokTerkait >= u.nominalPersediaan * 0.99 ? " ⚠ PERSEDIAAN SUDAH ADA DI STOK" : ""}` : ""}${u.sudahDikoreksi ? " · SUDAH dikoreksi" : ""}`);
    console.log(`\nANGSURAN Finance ke supplier ber-UTG yang mendebit persediaan (${plan.angsuran.length}):`);
    for (const a of plan.angsuran) console.log(`   ${a.txNumber} (${day(a.date)}) ${rp(a.nominal)} di ${a.akun} → ${a.utg}${a.sebelumUtg ? " · SEBELUM UTG → Dr Ekuitas Saldo Awal (UTG tidak dikurangi)" : " · sesudah UTG → Dr 2-1100, bayar UTG"}${a.sudahDikoreksi ? " · SUDAH dikoreksi" : ""} · ${a.teks.slice(0, 60)}`);
    console.log(`\nUTANG TANPA CATATAN (tanpa UTG; menunggu data dari user, tidak dikoreksi) (${plan.tanpaCatatan.length}):`);
    for (const t of plan.tanpaCatatan) console.log(`   ${t.txNumber} (${day(t.date)}) ${rp(t.nominal)} di ${t.akun}${t.sudahDikoreksi ? " · SUDAH dikoreksi" : ""} · ${t.teks.slice(0, 60)}`);
    console.log(`\nBaris koreksi terpilih: ${lines.length}${apply ? `, ${journals} jurnal dibuat` : ""}`);
    for (const l of lines) {
      const w = l.gapRekon !== undefined ? (Math.abs(l.gapRekon) > 1000 ? ` · selisih rekon ${rp(l.gapRekon)} (TERJELASKAN di rekon → koreksi ini menggantikan koreksi rekon, tidak dobel)` : " ⚠ TIDAK ada selisih di rekon (stok masuknya tercatat?) → kredit ini bisa membuat persediaan KURANG dari stok") : l.stokTerkait && l.stokTerkait >= l.amount * 0.99 ? " ⚠ stok masuk sudah ada" : "";
      console.log(`   ${l.ref}: Dr ${l.akunDr} / Cr ${l.akunCr} ${rp(l.amount)}${w}`);
    }
    const tot = new Map<string, number>();
    for (const l of lines) tot.set(l.akunCr, (tot.get(l.akunCr) ?? 0) + l.amount);
    for (const [a, v] of tot) console.log(`   Σ Cr ${a}: ${rp(v)}`);
    console.log("\nDAMPAK ke rekonsiliasi persediaan (selisih = buku besar − nilai stok; sisa = selisih yang belum terjelaskan):");
    if (!dampak) console.log("   (tidak dapat dihitung)");
    else for (const d of dampak.filter((x) => x.diffSebelum !== x.diffSesudah || x.sisaSebelum !== x.sisaSesudah)) console.log(`   ${d.code} ${d.name}: selisih ${rp(d.diffSebelum)} → ${rp(d.diffSesudah)} · sisa tak terjelaskan ${rp(d.sisaSebelum)} → ${rp(d.sisaSesudah)}${d.sisaSesudah < -1000 ? " ⚠ buku besar KURANG dari stok" : ""}`);
    if (!ua && !ang && !tc) console.log("\nTambahkan --utang-awal=ekuitas, --angsuran=ya dan/atau --tanpa-catatan=<TRX,...> (pratinjau), lalu --jalankan setelah user mengonfirmasi.");
  })
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
