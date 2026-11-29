/*
 * Koreksi saldo Single Pack: barang yang dipakai Packing (flowItem laporan shift) minus sedangkan barang Single Pack lain seri yang sama plus di lokasi itu
 * → penyesuaian berpasangan (ref SETUP:SATUKAN-SP-LANJUT; tanpa jurnal bila nilai rata-rata sama). PRATINJAU bawaan.
 *   npm run koreksi:single-pack-saldo                       -> pratinjau (saldo dipindah + tugas borongan yang barang keluarannya bukan flowItem)
 *   npm run koreksi:single-pack-saldo -- --petakan-tugas    -> sertakan pengalihan barang keluaran tugas borongan ke flowItem
 *   ... --jalankan                                          -> menyimpan (jalankan `npm run backup` dulu)
 * Jalankan npm run diagnosa:single-pack-alur dulu untuk memastikan penyebabnya.
 */
import { PrismaClient } from "@prisma/client";
import { planSinglePackSaldo } from "../src/lib/singlePackAlur";
import { recordMovement } from "../src/lib/stock";

const prisma = new PrismaClient();
const apply = process.argv.includes("--jalankan");
const petakan = process.argv.includes("--petakan-tugas");
const REF = "SETUP:SATUKAN-SP-LANJUT";
const n = (x: number) => x.toLocaleString("id-ID");
(async () => {
  const plan = await planSinglePackSaldo(prisma);
  console.log(apply ? "MODE SIMPAN" : "PRATINJAU (belum disimpan)");
  for (const p of plan.pindah) console.log(`  ${p.variant}: ${n(p.qty)} pcs @ ${p.lokasi}: ${p.dari.sku} → ${p.ke.sku}${p.sameValue ? " (tanpa jurnal)" : ` (nilai rata-rata beda ${n(p.dari.avgCost)} vs ${n(p.ke.avgCost)}: dijurnal selisih persediaan)`}`);
  if (!plan.pindah.length) console.log("  tidak ada saldo yang bisa dipindah (tidak ada barang Single Pack lain yang plus di lokasi yang minus)");
  for (const t of plan.peta) console.log(`  tugas ${t.code} (${t.variant}): barang keluaran ${t.dari} → ${t.ke}${petakan ? "" : "  [hanya dengan --petakan-tugas]"}`);
  if (!apply) return console.log("\nBila sudah sesuai (setelah npm run backup): tambahkan --jalankan");
  const actor = { id: "script", name: "Skrip koreksi Single Pack" };
  await prisma.$transaction(async (tx) => {
    for (const p of plan.pindah) {
      const note = `Koreksi Single Pack: ${p.dari.sku} → ${p.ke.sku} (hasil tercatat di barang lain)`;
      await recordMovement(tx, { type: "PENYESUAIAN", itemId: p.dari.id, fromLocationId: p.lokasiId, qty: p.qty, increase: false, allowNegative: true, noJournal: p.sameValue, ref: REF, note }, actor);
      await recordMovement(tx, { type: "PENYESUAIAN", itemId: p.ke.id, fromLocationId: p.lokasiId, qty: p.qty, increase: true, allowNegative: true, noJournal: p.sameValue, ref: REF, note }, actor);
    }
    if (petakan) for (const t of plan.peta) {
      const to = await tx.item.findUniqueOrThrow({ where: { sku: t.ke } });
      await tx.pieceTask.update({ where: { code: t.code }, data: { outputItemId: to.id } });
    }
  }, { timeout: 60000 });
  console.log(`DISIMPAN: ${plan.pindah.length} pemindahan${petakan ? `, ${plan.peta.length} tugas dialihkan` : ""}`);
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
