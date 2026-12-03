/*
 * Koreksi HPP Single Pack per barang (SETELAH reklas jenis: `npm run koreksi:reklas-tipe -- --sku=... --dari=BARANG_JADI --dasar=gl`).
 * Selisih = nilai stok (qty × harga rata-rata) − (saldo GL yang menempel ke barang + perkiraan stok awal massal). Positif = persediaan kurang karena HPP keluaran Packing terlalu besar
 * → Dr persediaan jenis sekarang / Cr HPP, dibatasi sebesar HPP yang dibukukan lewat keluaran barang itu. Negatif = Dr HPP / Cr persediaan. Jurnal baru; PRATINJAU bawaan.
 *   npm run koreksi:hpp-single-pack -- --sku=MG-001,MG-002,MG-003,MG-064
 *   ... --awal=nol          abaikan perkiraan stok awal (bila nilai stok awal massal diragukan)
 *   ... --maks=500000       batas Rp per barang
 *   ... --jalankan          menyimpan (jalankan `npm run backup` dulu)
 * Perkiraan stok awal = nilai mutasi AWAL/CUTOVER/STOK_AWAL − jurnal yang sudah menempel (jurnal stok awal dibukukan massal per jenis, selisih harga rata-rata saat stok awal tidak terpisah per barang).
 */
import { PrismaClient } from "@prisma/client";
import { planHppSinglePack, terapkanHppSinglePack } from "../src/lib/koreksiHppSinglePack";

const prisma = new PrismaClient();
const apply = process.argv.includes("--jalankan");
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const n = (x: number) => Math.round(x).toLocaleString("id-ID");
(async () => {
  const skus = arg("sku")?.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!skus?.length) throw new Error("Isi --sku=MG-001,...");
  const awal = (arg("awal") ?? "estimasi") as "estimasi" | "nol";
  if (awal !== "estimasi" && awal !== "nol") throw new Error("--awal=estimasi|nol");
  const maksS = arg("maks");
  const maks = maksS ? Number(maksS) : undefined;
  if (maks != null && !(maks >= 0)) throw new Error("--maks: angka ≥ 0");
  const rows = await planHppSinglePack(prisma, skus, { awal, maks });
  console.log(apply ? "MODE SIMPAN" : "PRATINJAU (belum disimpan)");
  for (const s of skus) if (!rows.some((r) => r.sku === s)) console.log(`  (${s}: tidak ditemukan)`);
  for (const r of rows) {
    console.log(`  ${r.sku} ${r.name.slice(0, 30)} [${r.akunJenis}] qty ${n(r.qty)} · nilai stok ${n(r.nilaiStok)} · GL menempel ${n(r.glTotal)} + stok awal(≈) ${n(r.awalEstimasi)} = ${n(r.glDenganAwal)} → selisih ${n(r.selisih)}`);
    console.log(`      usulan: ${r.usulan === 0 ? "tidak ada (dalam toleransi / nol)" : r.usulan > 0 ? `Dr ${r.akunJenis} / Cr HPP Rp ${n(r.usulan)}` : `Dr HPP / Cr ${r.akunJenis} Rp ${n(-r.usulan)}`}${r.dibatasi ? ` · ${r.dibatasi}` : ""}`);
  }
  console.log(`  total usulan (bertanda, + = HPP dikurangi) ≈ Rp ${n(rows.reduce((a, r) => a + r.usulan, 0))}`);
  if (!apply) return console.log("\nBila sudah sesuai (setelah reklas jenis & npm run backup): tambahkan --jalankan");
  const r = await prisma.$transaction(async (tx) => terapkanHppSinglePack(tx, await planHppSinglePack(tx, skus, { awal, maks }), { id: "script", name: "Skrip koreksi HPP Single Pack" }), { timeout: 120_000 });
  console.log(`DISIMPAN: ${r.n} jurnal koreksi, total Rp ${n(r.total)}`);
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
