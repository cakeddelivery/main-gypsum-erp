/*
 * READ-ONLY. Barang masuk yang diinput divisi lewat LAPORAN SHIFT: tersimpan? tertaut ke Pembelian? menghasilkan mutasi stok (PENERIMAAN)? atau tidak?
 * Menampilkan per laporan: barang masuk (BMK-…), hitungan stok akhir, penyesuaian stok (LAP), dan ringkasan barang masuk belum tertaut per divisi.
 *   npm run diagnosa:laporan-barang-masuk -- --divisi=Assembling --terakhir=3
 */
import { PrismaClient } from "@prisma/client";
import { diagnosaBarangMasuk } from "../src/lib/diagnosaBahan";

const prisma = new PrismaClient();
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const n = (x: number) => x.toLocaleString("id-ID");
(async () => {
  const terakhir = Number(arg("terakhir") ?? 3);
  if (!Number.isInteger(terakhir) || terakhir < 1 || terakhir > 50) throw new Error("--terakhir=1..50");
  const d = await diagnosaBarangMasuk(prisma, { divisi: arg("divisi"), terakhir });
  for (const l of d.laporan) {
    console.log(`\n${l.divisi} · ${l.tanggal} ${l.shift} · ${l.status} · stok akhir ${l.stokDiterapkan ? "diterapkan" : "BELUM diterapkan"} (laporan ${l.id})`);
    if (!l.barangMasuk.length) console.log("   barang masuk: (tidak ada)");
    for (const b of l.barangMasuk) console.log(`   barang masuk ${b.nomor} ${b.item} ${n(b.qty)} ${b.unit} · ${b.waktu} UTC${b.pemasok ? ` · ${b.pemasok}` : ""} → ${b.tertaut ? `pembelian ${b.tertaut}` : "belum tertaut"} · ${b.catatan}`);
    if (l.hitungan.length) console.log(`   hitungan stok akhir (${l.hitungan.length} bahan): ${l.hitungan.slice(0, 12).map((h) => `${h.item} ${n(h.qty)}`).join(" · ")}`);
    if (l.lap.length) console.log(`   penyesuaian stok dari laporan (${l.lap.length}): ${l.lap.slice(0, 12).map((x) => `${x.item} ${x.arah}${n(x.qty)}`).join(" · ")}`);
    for (const v of l.vonis) console.log(`   ► ${v}`);
  }
  console.log("\nBarang masuk BELUM tertaut ke Pembelian per divisi (fisik ada, stok sistem belum bertambah):");
  for (const b of d.belumTertaut) console.log(`   ${b.divisi}: ${b.jumlah} barang masuk, tertua ${b.hariTertua} hari`);
  if (!d.belumTertaut.length) console.log("   (tidak ada)");
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
