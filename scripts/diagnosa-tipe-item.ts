/*
 * READ-ONLY. Mengapa saldo barang terbelah antar gudang, dan kapan/siapa mengubah JENIS barang (setengah jadi ↔ barang jadi):
 * audit log, mutasi SETUP/REKON pemindah gudang, versi posting laporan shift (LPH) per gudang, jurnal persediaan per akun.
 *   npm run diagnosa:tipe-item -- --sku=MG-001,MG-002,MG-003,MG-064
 */
import { PrismaClient } from "@prisma/client";
import { diagnosaTipeItem } from "../src/lib/diagnosaTipeItem";

const prisma = new PrismaClient();
const rp = (n: number) => `Rp ${Math.round(n).toLocaleString("id-ID")}`;
(async () => {
  const sku = process.argv.find((a) => a.startsWith("--sku="))?.slice(6).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!sku?.length) throw new Error("Isi --sku=MG-001,MG-002,...");
  const rows = await diagnosaTipeItem(prisma, sku);
  for (const sk of sku) if (!rows.some((r) => r.sku === sk)) console.log(`(${sk}: tidak ditemukan)`);
  for (const r of rows) {
    console.log(`\n${r.sku} ${r.name} [${r.type}] harga rata-rata ${rp(r.avgCost)}`);
    console.log(`   lokasi benar: ${r.lokasiBenar ?? "?"} · total gudang ${r.totalGudang} · saldo: ${r.saldo.map((s) => `${s.lokasi}${s.gudang ? "" : " (titik/divisi)"} ${s.qty}`).join(" · ") || "-"}`);
    console.log(`   nilai stok ≈ ${rp(r.nilaiStok)} · jurnal mutasi per akun: ${Object.entries(r.jurnalStok).map(([k, v]) => `${k} ${rp(v)}`).join(", ") || "-"}`);
    for (const j of r.jejakTipe) console.log(`   jejak jenis: ${j}`);
    for (const j of r.jejakSetup.slice(-6)) console.log(`   jejak setup: ${j}`);
    for (const p of r.posting.filter((x) => x.lokasiBerbeda || x.versi.length > 1).slice(-6)) {
      console.log(`   laporan ${p.laporanId}${p.lokasiBerbeda ? "  ⚠ gudang berbeda antar versi" : ""}`);
      for (const v of p.versi) console.log(`      ${v.tanggal} ${v.ref} @ ${v.lokasi}: ${v.masuk ? `+${v.masuk}` : `−${v.keluar}`}`);
    }
    for (const v of r.vonis) console.log(`   ► ${v}`);
  }
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
