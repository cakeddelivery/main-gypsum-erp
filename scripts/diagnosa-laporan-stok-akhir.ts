/*
 * DIAGNOSA READ-ONLY isi stok akhir laporan shift terakhir sebuah divisi (kunci data, barang yang dihitung, dan khusus Single Pack per karakter:
 * apakah form divisi memintanya, divisi barangnya, hitungan di tiap laporan). Tidak mengubah apa pun.
 *   npm run diagnosa:laporan-stok-akhir -- --divisi=Packing --terakhir=3
 */
import { PrismaClient } from "@prisma/client";
import { diagnosaLaporanStok } from "../src/lib/diagnosaLaporanStok";

const prisma = new PrismaClient();
const opt = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const n = (x: number | null) => (x == null ? "—" : x.toLocaleString("id-ID"));
diagnosaLaporanStok(prisma, { divisi: opt("divisi") ?? "Packing", terakhir: Number(opt("terakhir") ?? 3) })
  .then((d) => {
    console.log(`Divisi cocok: ${d.divisi.map((x) => `${x.name} [${x.template ?? "-"}]`).join(", ") || "(tidak ada)"}`);
    for (const m of d.masalah) console.log(`⚠ ${m}`);
    for (const r of d.laporan) {
      console.log(`\n== ${r.divisi} ${r.tanggal} ${r.shift} [${r.status}] laporan ${r.id}`);
      console.log(`   kunci data kerja: ${r.kunciWork.join(", ") || "(kosong)"}`);
      console.log(`   _hasil (${r.hasil.length}): ${r.hasil.map((h) => `${h.sku ?? h.kunci}${h.nama ? ` "${h.nama.slice(0, 24)}"` : ""}=${n(h.qty)}`).join(" · ") || "(kosong)"}`);
      console.log(`   stockCount (${r.stockCount.length}): ${r.stockCount.map((h) => `${h.sku ?? h.itemId}=${n(h.qty)}`).join(" · ") || "(kosong)"}`);
      if (r.resultApplied.length) console.log(`   hasil diterapkan ke stok: ${r.resultApplied.map((h) => `${h.sku ?? h.itemId}=${n(h.qty)}`).join(" · ")}`);
      for (const s of r.singlePack) console.log(`   Single Pack ${s.sku} "${s.nama.slice(0, 26)}" · divisi barang ${s.divisiItem ?? "kosong"} · diminta form: ${s.diminta ? "ya" : "TIDAK"} · hitungan _hasil ${n(s.qtyHasil)} · stockCount ${n(s.qtyStockCount)}`);
    }
  })
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
