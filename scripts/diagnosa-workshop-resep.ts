/*
 * READ-ONLY. Cek apakah Single Pack per karakter (dan produk Paket) punya RESEP sehingga bisa diproduksi / dirakit ulang di Stok › Produksi workshop (WSP) / Rakit ulang (RAS):
 * sumber resep, komponen + stok + harga, perkiraan biaya bahan per unit, jumlah maksimum yang bisa dibuat dari stok sekarang, dan masalah (tanpa resep, bahan berharga 0, stok kurang).
 *   npm run diagnosa:workshop-resep                      -> Single Pack per karakter + semua Paket aktif
 *   npm run diagnosa:workshop-resep -- --sku=MG-001,MG-002
 */
import { PrismaClient } from "@prisma/client";
import { diagnosaWorkshopResep } from "../src/lib/diagnosaWorkshop";

const prisma = new PrismaClient();
const n = (x: number) => Math.round(x).toLocaleString("id-ID");
(async () => {
  const skus = process.argv.find((a) => a.startsWith("--sku="))?.slice(6).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const rows = await diagnosaWorkshopResep(prisma, { skus });
  if (!rows.length) console.log("(tidak ada barang yang cocok)");
  for (const r of rows) {
    console.log(`\n${r.sku} ${r.name} [${r.type}${r.aktif ? "" : ", NONAKTIF"}] resep: ${r.sumber} · ${r.muncul ? "muncul di workshop" : "TIDAK muncul di workshop"} · harga rata-rata ${n(r.avgCost)} · biaya bahan/unit ≈ ${n(r.biayaBahan)} · maks dibuat dari stok: ${r.maksProduksi ?? "-"}`);
    for (const k of r.komponen) console.log(`   ${k.sku} ${k.name.slice(0, 36)} [${k.type}] resep ${k.qtyResep} ${k.satuanResep} → ${k.perUnitStok} ${k.unit}/unit · stok ${k.stok} · harga ${n(k.avgCost)}${k.catatan.length ? ` · ⚠ ${k.catatan.join("; ")}` : ""}`);
    for (const v of r.vonis) console.log(`   ► ${v}`);
  }
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
