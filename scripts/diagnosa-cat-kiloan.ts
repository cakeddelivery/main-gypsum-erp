/*
 * READ-ONLY. Mengapa stok bahan (mis. cat kiloan) minus di gudang bahan baku dan KRM borongan ditolak "stok tidak cukup":
 * saldo per lokasi, barang masuk laporan shift yang belum tertaut ke Pembelian (fisik ada, stok sistem belum), satuan (kg vs gram), mutasi per jenis ref,
 * hitungan stok akhir terakhir dan lokasi penyesuaiannya.
 *   npm run diagnosa:cat-kiloan                          -> semua bahan baku bernama "cat"
 *   npm run diagnosa:cat-kiloan -- --sku=BB-ASM-015,BB-ASM-016 --nama=cat
 */
import { PrismaClient } from "@prisma/client";
import { diagnosaBahan } from "../src/lib/diagnosaBahan";

const prisma = new PrismaClient();
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const n = (x: number) => x.toLocaleString("id-ID");
(async () => {
  const skus = arg("sku")?.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const nama = arg("nama") ?? (skus?.length ? undefined : "cat");
  const rows = await diagnosaBahan(prisma, { skus, nama });
  if (!rows.length) console.log("(tidak ada bahan baku yang cocok)");
  for (const r of rows) {
    console.log(`\n${r.sku} ${r.name} [${r.unit}${r.hppUnit ? ` · resep ${r.hppUnit}, 1 ${r.unit} = ${r.hppFactor} ${r.hppUnit}` : ""}] divisi ${r.divisi ?? "-"}`);
    console.log(`   saldo: ${r.saldo.map((s) => `${s.lokasi}${s.gudang ? " (gudang bahan)" : ""} ${n(s.qty)}`).join(" · ") || "-"} · total ${n(r.total)}`);
    if (r.pending.length) {
      console.log(`   barang masuk BELUM TERTAUT: ${n(r.pendingQty)} ${r.unit} (${r.pending.length}) → perkiraan fisik gudang ${n(r.perkiraanFisik)}`);
      for (const p of r.pending.slice(0, 8)) console.log(`      ${p.nomor} ${n(p.qty)} · ${p.waktu} UTC · ${p.laporan}${p.pemasok ? ` · ${p.pemasok}` : ""}`);
    }
    console.log(`   mutasi per jenis ref: ${r.mutasi.slice(0, 8).map((m) => `${m.grup} +${n(m.masuk)}/−${n(m.keluar)}`).join(" · ")}`);
    if (r.hitungan.length) console.log(`   hitungan stok akhir: ${r.hitungan.map((h) => `${h.tanggal} ${h.laporan} = ${n(h.qty)}`).join(" · ")}`);
    if (r.opnameTerakhir.length) console.log(`   penyesuaian laporan (LAP) terakhir: ${r.opnameTerakhir.map((o) => `${o.waktu} ${o.arah}${n(o.qty)} @ ${o.lokasi}`).join(" · ")}`);
    console.log(`   KRM ke titik/driver 30 hari: ${n(r.krm30hari)} · keluaran terbesar: ${r.keluarBesar.map((k) => `${n(k.qty)} ${k.ref ?? ""} ${k.waktu}`).join(" | ")}`);
    for (const v of r.vonis) console.log(`   ► ${v}`);
  }
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
