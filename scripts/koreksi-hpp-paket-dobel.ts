/*
 * Penjualan offline/bot produk PAKET (12/24/48/96) yang sudah terlanjur mengurangi stok Paket dan membukukan HPP, padahal komponen Single Pack juga keluar
 * ke HPP di laporan shift Packing → biaya Single Pack terhitung DUA KALI (dan 1-1403 dikredit untuk Paket yang tidak pernah diproduksi).
 * Koreksi (PRATINJAU bawaan): jurnal HPP penjualan dibalik (jurnal baru, tidak ada yang dihapus; tanggal = tanggal penjualan bila periode terbuka, selain itu hari ini)
 * dan stok Paket dikembalikan (PENERIMAAN tanpa jurnal, ref KOREKSI:HPP-PAKET:<nomor>). Idempoten. Penjualan dibatalkan dilewati.
 *   npm run koreksi:hpp-paket-dobel -- --dari=2026-11-01 --sampai=2026-11-30
 *   ... --sale=JUAL-xxx,JUAL-yyy   hanya nota itu       --kecuali=JUAL-zzz   lewati nota itu
 *   ... --jalankan                 menyimpan (jalankan `npm run backup` dulu)
 * Hanya jalankan untuk nota yang pengirimannya JUGA dicatat di laporan Packing (dikonfirmasi user: penjualan offline Paket).
 */
import { PrismaClient } from "@prisma/client";
import { planHppPaket, terapkanHppPaket } from "../src/lib/koreksiHppPaket";

const prisma = new PrismaClient();
const apply = process.argv.includes("--jalankan");
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const list = (k: string) => arg(k)?.split(",").map((s) => s.trim()).filter(Boolean);
const n = (x: number) => x.toLocaleString("id-ID");
(async () => {
  const dari = arg("dari"), sampai = arg("sampai");
  for (const d of [dari, sampai]) if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error("--dari / --sampai: YYYY-MM-DD");
  const rows = await planHppPaket(prisma, { dari, sampai, sale: list("sale"), kecuali: list("kecuali") });
  console.log(apply ? "MODE SIMPAN" : "PRATINJAU (belum disimpan)");
  const todo = rows.filter((r) => !r.sudah);
  for (const r of rows) console.log(`  ${r.sale} ${r.tanggal} ${r.sku} ${r.item.slice(0, 40)} × ${n(r.qty)} @ ${n(r.unitCost)} = Rp ${n(r.nilai)} · jurnal ${r.journal ?? "-"}${r.sudah ? ` · DILEWATI (${r.alasan})` : r.alasan ? ` · ${r.alasan}` : ""}`);
  if (!rows.length) console.log("  tidak ada penjualan Paket yang mengurangi stok/HPP pada rentang ini");
  console.log(`  ${todo.length} baris dikoreksi · HPP dobel dibalik ≈ Rp ${n(todo.reduce((a, r) => a + r.nilai, 0))} (Dr 1-1403 / Cr HPP) · stok Paket kembali ${n(todo.reduce((a, r) => a + r.qty, 0))} pcs`);
  if (!apply) return console.log("\nBila sudah sesuai (setelah npm run backup): tambahkan --jalankan");
  const r = await prisma.$transaction(async (tx) => terapkanHppPaket(tx, (await planHppPaket(tx, { dari, sampai, sale: list("sale"), kecuali: list("kecuali") })), { id: "script", name: "Skrip koreksi HPP dobel Paket" }), { timeout: 120_000 });
  console.log(`DISIMPAN: ${r.n} baris, HPP dibalik Rp ${n(r.total)}`);
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
