/*
 * READ-ONLY. Per barang: nilai mutasi stok vs jurnal persediaan yang menempel ke barang itu, per jenis referensi (LPH, HSB, JUAL, OPN, ...) dan akun 1-1401/1-1402/1-1403.
 * Menjawab: berapa saldo GL yang menempel ke Single Pack di 1-1403 vs 1-1402 (dasar reklas jenis), dan jenis ref mana yang membuat GL lebih kecil/besar dari stok.
 *   npm run diagnosa:persediaan-item -- --sku=MG-001,MG-002,MG-003,MG-064
 */
import { PrismaClient } from "@prisma/client";
import { diagnosaPersediaanItem } from "../src/lib/persediaanItem";

const prisma = new PrismaClient();
const n = (x: number) => Math.round(x).toLocaleString("id-ID");
(async () => {
  const skus = process.argv.find((a) => a.startsWith("--sku="))?.slice(6).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!skus?.length) throw new Error("Isi --sku=MG-001,MG-002,...");
  const rows = await diagnosaPersediaanItem(prisma, skus);
  for (const s of skus) if (!rows.some((r) => r.sku === s)) console.log(`(${s}: tidak ditemukan)`);
  let gl: Record<string, number> = {};
  for (const r of rows) {
    console.log(`\n${r.sku} ${r.name} [${r.type} → akun ${r.akunJenis}] qty ${n(r.qty)} × harga rata-rata ${n(r.avgCost)} = nilai stok Rp ${n(r.nilaiStok)}`);
    console.log("   akun      jenis ref       mutasi         jurnal         selisih");
    for (const x of r.rows) console.log(`   ${x.akun}  ${x.grup.padEnd(14)} ${n(x.mutasi).padStart(12)} ${n(x.jurnal).padStart(14)} ${n(x.selisih).padStart(14)}`);
    console.log(`   saldo GL yang menempel: ${Object.entries(r.glPerAkun).map(([a, v]) => `${a} Rp ${n(v)}`).join(" · ") || "-"} · total Rp ${n(r.glTotal)} (nilai stok Rp ${n(r.nilaiStok)})`);
    console.log(`   perkiraan stok awal massal (tidak menempel): Rp ${n(r.awalEstimasi)} → GL + stok awal Rp ${n(r.glDenganAwal)} · selisih terhadap nilai stok Rp ${n(r.selisihNilai)} (+ = persediaan kurang; HPP keluaran Rp ${n(r.hppKeluar)})`);
    for (const k of r.reklas) console.log(`   ► reklas usulan: ${k.dari} → ${k.ke} Rp ${n(k.nilai)}  (npm run koreksi:reklas-tipe -- --sku=${r.sku} --dari=<JENIS_LAMA> --dasar=gl)`);
    for (const [a, v] of Object.entries(r.glPerAkun)) gl[a] = (gl[a] ?? 0) + v;
  }
  console.log(`\nTOTAL semua barang di atas, saldo GL menempel: ${Object.entries(gl).map(([a, v]) => `${a} Rp ${n(v)}`).join(" · ") || "-"} · nilai stok Rp ${n(rows.reduce((a, r) => a + r.nilaiStok, 0))}`);
  console.log("Catatan: jurnal laporan shift & stok awal massal tidak menempel per barang (lihat vonis rekon per akun di npm run cek:rekonsiliasi-persediaan). Koreksi selisih: npm run koreksi:hpp-single-pack (pratinjau).");
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
