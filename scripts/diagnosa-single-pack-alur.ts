/*
 * DIAGNOSA READ-ONLY alur Single Pack: barang yang menerima hasil vs barang yang dipakai Packing, mutasi ref SETUP, pemakaian setelah penyatuan,
 * keluaran tugas borongan Assembling. Tidak mengubah apa pun.
 *   npm run diagnosa:single-pack-alur
 */
import { PrismaClient } from "@prisma/client";
import { diagnosaSinglePackAlur } from "../src/lib/singlePackAlur";

const prisma = new PrismaClient();
const n = (x: number) => x.toLocaleString("id-ID");
diagnosaSinglePackAlur(prisma)
  .then((vs) => {
    for (const v of vs) {
      console.log(`\n=== ${v.variant} ===`);
      for (const t of v.tugas) console.log(`  tugas ${t.code} "${t.name}" → barang keluaran ${t.outputSku ?? "(tidak ada)"} ${t.outputName ?? ""} · total setoran ${n(t.setoran)}`);
      for (const i of v.items) {
        console.log(`  ${i.sku} "${i.name}" [${i.type}] ${i.active ? "aktif" : "NONAKTIF"}${i.flowItem ? " · flowItem laporan shift" : ""} · saldo ${i.saldo.map((s) => `${s.lokasi} ${n(s.qty)}`).join(", ") || "0"}`);
        console.log(`     mutasi: ${i.flows.slice(0, 8).map((f) => `${f.ref} +${n(f.masuk)}/−${n(f.keluar)} (${f.pertama}…${f.terakhir})`).join(" · ")}`);
        for (const f of i.flows.filter((x) => /^SETUP|^REKON/i.test(x.ref) && x.catatan)) console.log(`     ${f.ref}: ${f.catatan}`);
        if (i.awal) console.log(`     stok awal ${n(i.awal.qty)} (${i.awal.tanggal}) · pemakaian sebelum tanggal itu ${n(i.keluarSebelumAwal)} · sesudah ${n(i.keluarSesudahAwal)} · saldo bila dihitung sejak stok awal ${n(i.saldoSejakAwal ?? 0)}`);
        for (const q of i.pasangan) console.log(`     SETUP ${q.tanggal}: lawan ${q.sku} "${q.name}" ${q.active ? "aktif" : "nonaktif"} ${q.arah === "masuk" ? "MENERIMA" : "KELUAR"} ${n(q.qty)} · saldo sekarang ${q.saldo.map((x) => `${x.lokasi} ${n(x.qty)}`).join(", ") || "0"}`);
        if (i.keluarSetelahSetup) console.log(`     ⚠ pemakaian setelah SETUP ${i.setupTerakhir}: ${n(i.keluarSetelahSetup)}`);
        console.log(`     dipakai: ${i.usedBy.join("; ") || "tidak ada"}`);
      }
      for (const x of v.vonis) console.log(`  ⇒ ${x}`);
    }
  })
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
