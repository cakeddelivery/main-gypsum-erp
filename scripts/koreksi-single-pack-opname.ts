/*
 * Opname Single Pack per karakter: saldo Gudang Barang Jadi barang yang dipakai Packing (flowItem laporan shift) disamakan dengan HITUNGAN FISIK.
 * PRATINJAU bawaan; hitungan fisik wajib dari user. Selisih = fisik − saldo sistem (PENYESUAIAN, ref OPN:SP:<SERI>; dijurnal ke Beban Selisih Persediaan
 * sebesar selisih × harga rata-rata). Idempoten (dihitung ulang dari saldo).
 *   npm run koreksi:single-pack-opname -- --hewan=1200 --cowok=900 --cewek=1000 --transportasi=800
 *   ... --jalankan     -> menyimpan (jalankan `npm run backup` dulu)
 *   --dari-laporan=terakhir|YYYY-MM-DD   ambil hitungan dari stok akhir laporan shift (Packing/Assembling) terakhir yang memuat barang tiap seri
 *                                        (sampai tanggal itu); pratinjau menampilkan sumber laporannya. --hewan= dst. menimpa nilai dari laporan.
 * Seri yang tidak disebut tidak disentuh.
 */
import { PrismaClient, type ProductVariant } from "@prisma/client";
import { fisikDariLaporan, planOpnameSinglePack } from "../src/lib/singlePackAlur";
import { locationSettings, recordMovement } from "../src/lib/stock";

const prisma = new PrismaClient();
const apply = process.argv.includes("--jalankan");
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const n = (x: number) => x.toLocaleString("id-ID");
(async () => {
  const fisik: Partial<Record<ProductVariant, number>> = {};
  for (const [k, v] of [["hewan", "HEWAN"], ["cowok", "COWOK"], ["cewek", "CEWEK"], ["transportasi", "TRANSPORTASI"]] as const) {
    const x = arg(k);
    if (x === undefined) continue;
    const q = Number(x);
    if (!Number.isFinite(q) || q < 0) throw new Error(`--${k}: angka ≥ 0`);
    fisik[v] = q;
  }
  const sumber: Partial<Record<ProductVariant, string>> = {};
  const dl = arg("dari-laporan");
  if (dl) {
    const sampai = dl === "terakhir" ? undefined : dl;
    if (sampai && !/^\d{4}-\d{2}-\d{2}$/.test(sampai)) throw new Error("--dari-laporan=terakhir atau YYYY-MM-DD");
    for (const f of await prisma.$transaction((tx) => fisikDariLaporan(tx, sampai))) if (fisik[f.variant] === undefined) { fisik[f.variant] = f.qty; sumber[f.variant] = f.sumber; }
    for (const v of ["HEWAN", "COWOK", "CEWEK", "TRANSPORTASI"] as const) if (fisik[v] === undefined) console.log(`  (${v}: tidak ada laporan yang memuat hitungan barangnya, tidak disentuh)`);
  }
  if (!Object.keys(fisik).length) throw new Error("Isi hitungan fisik: --hewan=N --cowok=N --cewek=N --transportasi=N atau --dari-laporan=terakhir");
  const locs = await locationSettings(prisma);
  if (!locs.finished) throw new Error("Gudang barang jadi belum diatur");
  const plan = await planOpnameSinglePack(prisma, fisik, locs.finished);
  console.log(apply ? "MODE SIMPAN" : "PRATINJAU (belum disimpan)");
  for (const p of plan) console.log(`  ${p.variant} ${p.item.sku} @ ${p.lokasi}: sistem ${n(p.sekarang)} → fisik ${n(p.fisik)} (${p.delta > 0 ? "+" : ""}${n(p.delta)}) ≈ Rp ${n(p.nilai)} (harga rata-rata ${n(p.item.avgCost)})${sumber[p.variant] ? ` · sumber: ${sumber[p.variant]}` : " · sumber: --" + p.variant.toLowerCase()}`);
  if (!plan.length) console.log("  tidak ada selisih (saldo sudah sama dengan hitungan fisik)");
  console.log(`  total nilai penyesuaian ≈ Rp ${n(plan.reduce((a, p) => a + p.nilai, 0))} → Beban Selisih Persediaan`);
  if (!apply) return console.log("\nBila sudah sesuai (setelah npm run backup): tambahkan --jalankan");
  const actor = { id: "script", name: "Skrip opname Single Pack" };
  await prisma.$transaction(async (tx) => {
    for (const p of plan) await recordMovement(tx, { type: "PENYESUAIAN", itemId: p.item.id, fromLocationId: p.lokasiId, qty: Math.abs(p.delta), increase: p.delta > 0, allowNegative: true, ref: `OPN:SP:${p.variant}`, note: `Opname Single Pack ${p.variant}: hitungan fisik ${p.fisik}`, date: new Date() }, actor);
  }, { timeout: 60000 });
  console.log(`DISIMPAN: ${plan.length} penyesuaian`);
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
