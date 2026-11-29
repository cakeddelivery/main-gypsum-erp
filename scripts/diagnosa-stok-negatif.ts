/*
 * DIAGNOSA READ-ONLY barang yang minus di gudang utama: dari mana saldo lokasi terbentuk (masuk/keluar per jenis referensi),
 * saldo plus di titik/driver, barang sebangsa, dan saran. Tidak mengubah apa pun.
 *   npm run diagnosa:stok-negatif
 *   npm run diagnosa:stok-negatif -- --sku=MG-001,MG-002
 */
import { PrismaClient } from "@prisma/client";
import { diagnosaMinus } from "../src/lib/diagnosaMinus";

const prisma = new PrismaClient();
const sku = process.argv.find((a) => a.startsWith("--sku="))?.slice(6).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
const n = (x: number) => x.toLocaleString("id-ID");
diagnosaMinus(prisma, sku?.length ? (s) => sku.includes(s.toUpperCase()) : undefined)
  .then((rows) => {
    console.log(`DIAGNOSA STOK MINUS (read-only) · ${rows.length} barang × gudang minus`);
    for (const r of rows) {
      console.log(`\n${r.sku} ${r.name.slice(0, 44)} @ ${r.lokasi}: ${n(r.qty)}  [${r.penyebab}]`);
      console.log(`   mutasi lokasi ini per jenis ref: ${r.flows.slice(0, 8).map((f) => `${f.group} +${n(f.masuk)}/−${n(f.keluar)}`).join(" · ")}`);
      if (r.plusDiLain.length) console.log(`   plus di lokasi lain: ${r.plusDiLain.map((p) => `${p.lokasi}${p.borongan ? " (titik/driver)" : ""} ${n(p.qty)}`).join(" · ")}`);
      if (r.serupa.length) console.log(`   barang sebangsa plus di sini: ${r.serupa.map((s) => `${s.sku} ${s.name.slice(0, 30)} ${n(s.qty)}`).join(" · ")}`);
      console.log(`   → ${r.saran}`);
    }
  })
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
