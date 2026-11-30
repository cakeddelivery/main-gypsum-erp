/*
 * Opname Single Pack per karakter: TOTAL saldo semua gudang barang yang dipakai Packing (flowItem laporan shift) disamakan dengan HITUNGAN FISIK.
 * PRATINJAU bawaan; hitungan fisik wajib dari user. Selisih = fisik − total gudang (PENYESUAIAN di lokasi yang benar menurut jenis barang, ref OPN:SP:<SERI>;
 * dijurnal ke Beban Selisih Persediaan sebesar selisih × harga rata-rata). Idempoten (dihitung ulang dari saldo).
 * DITOLAK (tidak ada yang disimpan) bila: total gudang sudah = fisik (tidak ada selisih), atau saldo masih TERBELAH antar gudang
 * (jalankan `npm run koreksi:lokasi-stok -- --jalankan` dulu, lalu ulangi pratinjau opname).
 *   npm run koreksi:single-pack-opname -- --hewan=1200 --cowok=900 --cewek=1000 --transportasi=800
 *   ... --jalankan     -> menyimpan (jalankan `npm run backup` dulu)
 *   --dari-laporan=terakhir|YYYY-MM-DD   ambil hitungan dari stok akhir laporan shift (Packing/Assembling) terakhir yang memuat barang tiap seri
 *                                        (sampai tanggal itu); pratinjau menampilkan sumber laporannya. --hewan= dst. menimpa nilai dari laporan.
 * Seri yang tidak disebut tidak disentuh.
 */
import { PrismaClient, type ProductVariant } from "@prisma/client";
import { fisikDariLaporan, planOpnameSinglePack, type OpnameCek } from "../src/lib/singlePackAlur";
import { recordMovement } from "../src/lib/stock";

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
  const cek: OpnameCek[] = [];
  const plan = await planOpnameSinglePack(prisma, fisik, cek);
  console.log(apply ? "MODE SIMPAN" : "PRATINJAU (belum disimpan)");
  for (const c of cek) console.log(`  ${c.variant} ${c.item.sku} [${c.item.type}] total gudang ${n(c.sekarang)} (${c.gudang.map((g) => `${g.lokasi} ${n(g.qty)}`).join(" + ") || "kosong"})${c.terbelah ? " ⚠ TERBELAH antar gudang" : ""} · fisik ${n(c.fisik)}`);
  for (const p of plan) console.log(`  → ${p.variant} ${p.item.sku} @ ${p.lokasi}: total ${n(p.sekarang)} → fisik ${n(p.fisik)} (${p.delta > 0 ? "+" : ""}${n(p.delta)}) ≈ Rp ${n(p.nilai)} (harga rata-rata ${n(p.item.avgCost)})${p.titik ? ` · stok titik/divisi ${n(p.titik)} tidak dihitung` : ""}${sumber[p.variant] ? ` · sumber: ${sumber[p.variant]}` : " · sumber: --" + p.variant.toLowerCase()}`);
  const sama = cek.filter((c) => !plan.some((p) => p.variant === c.variant));
  for (const c of sama) console.log(`  ✓ ${c.variant} ${c.item.sku}: total gudang ${n(c.sekarang)} sudah = fisik, TIDAK disentuh${c.terbelah ? " (tetapi saldo terbelah antar gudang: jalankan koreksi:lokasi-stok)" : ""}`);
  if (!plan.length) console.log("  tidak ada selisih (total gudang sudah sama dengan hitungan fisik)");
  console.log(`  total nilai penyesuaian ≈ Rp ${n(plan.reduce((a, p) => a + p.nilai, 0))} → Beban Selisih Persediaan`);
  if (!apply) return console.log("\nBila sudah sesuai (setelah npm run backup): tambahkan --jalankan");
  const terbelah = plan.filter((p) => p.terbelah);
  if (terbelah.length) throw new Error(`DITOLAK: saldo ${terbelah.map((p) => p.item.sku).join(", ")} terbelah antar gudang. Jalankan npm run koreksi:lokasi-stok (pratinjau, lalu --jalankan) dulu, ulangi opname.`);
  const actor = { id: "script", name: "Skrip opname Single Pack" };
  await prisma.$transaction(async (tx) => {
    const fresh = await planOpnameSinglePack(tx, fisik);
    if (fresh.length !== plan.length || fresh.some((f, i) => f.item.id !== plan[i].item.id || Math.abs(f.delta - plan[i].delta) > 0.0005 || f.terbelah)) throw new Error("Saldo berubah sejak pratinjau (atau terbelah): ulangi pratinjau");
    for (const p of plan) await recordMovement(tx, { type: "PENYESUAIAN", itemId: p.item.id, fromLocationId: p.lokasiId, qty: Math.abs(p.delta), increase: p.delta > 0, allowNegative: true, ref: `OPN:SP:${p.variant}`, note: `Opname Single Pack ${p.variant}: hitungan fisik ${p.fisik}`, date: new Date() }, actor);
  }, { timeout: 60000 });
  console.log(`DISIMPAN: ${plan.length} penyesuaian`);
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
