/*
 * Reklas jurnal persediaan untuk barang yang JENIS-nya sudah berubah (mis. Single Pack barang jadi 1-1403 → setengah jadi 1-1402).
 * Nilai (--dasar): gl (bawaan) = saldo GL yang MENEMPEL ke barang di akun jenis lama (jurnal mutasi + setoran borongan + pembaliknya; lihat `npm run diagnosa:persediaan-item`);
 * stok = total qty × harga rata-rata. Dr akun jenis sekarang / Cr akun jenis lama (jurnal baru, tidak ada yang dihapus; nilai negatif = arah sebaliknya). Idempoten per barang & arah.
 * Hanya perlu bila nilai barang masih tercatat di akun jenis lama (lihat `npm run diagnosa:tipe-item`, baris "Reklas" / akun lain) — cocokkan juga dengan `npm run cek:rekonsiliasi-persediaan`.
 *   npm run koreksi:reklas-tipe -- --sku=MG-001,MG-002 --dari=BARANG_JADI          -> pratinjau
 *   ... --jalankan                                                                  -> menyimpan (jalankan `npm run backup` dulu)
 */
import { PrismaClient, type ItemType } from "@prisma/client";
import { planReklasTipe, terapkanReklasTipe } from "../src/lib/diagnosaTipeItem";
import { rekonPersediaan } from "../src/lib/rekonPersediaan";

const prisma = new PrismaClient();
const apply = process.argv.includes("--jalankan");
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const rp = (n: number) => `Rp ${Math.round(n).toLocaleString("id-ID")}`;
(async () => {
  const sku = arg("sku")?.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const dari = arg("dari") as ItemType | undefined;
  if (!sku?.length || !dari || !["BAHAN_BAKU", "BARANG_DALAM_PROSES", "BARANG_JADI"].includes(dari)) throw new Error("Isi --sku=A,B dan --dari=BARANG_JADI|BARANG_DALAM_PROSES|BAHAN_BAKU (jenis LAMA)");
  const dasar = (arg("dasar") ?? "gl") as "gl" | "stok";
  if (dasar !== "gl" && dasar !== "stok") throw new Error("--dasar=gl|stok");
  const rows = await planReklasTipe(prisma, sku, dari, dasar);
  console.log(apply ? "MODE SIMPAN" : "PRATINJAU (belum disimpan)");
  for (const r of rows) console.log(`  ${r.sku} ${r.name}: ${r.dari} → ${r.ke} · qty ${r.qty} × ${rp(r.avgCost)} · dasar ${r.dasar}: ${r.nilai < 0 ? "−" : ""}${rp(Math.abs(r.nilai))}${r.nilai < 0 ? " (arah sebaliknya: Dr akun lama / Cr akun baru)" : ""}${r.sudah ? " · SUDAH direklas (dilewati)" : r.nilai === 0 || (r.dasar === "stok" && r.nilai < 0) ? " · nilai 0 (dilewati)" : ""}`);
  for (const s of sku) if (!rows.some((r) => r.sku === s)) console.log(`  ${s}: tidak ada / jenisnya masih ${dari} (tidak ada yang direklas)`);
  console.log(`  total reklas (bertanda) ≈ ${rp(rows.filter((r) => !r.sudah).reduce((a, r) => a + r.nilai, 0))}`);
  const rk = await rekonPersediaan(prisma);
  for (const a of rk.accounts) console.log(`  rekon ${a.code} ${a.name}: buku besar ${rp(a.gl)} · stok ${rp(a.stock)} · selisih ${rp(a.diff)}`);
  if (!apply) return console.log("\nReklas tepat bila akun jenis LAMA selisihnya + (GL > stok) dan akun jenis BARU − (GL < stok) sebesar total di atas. Bila sudah sesuai (setelah npm run backup): tambahkan --jalankan");
  const n = await prisma.$transaction((tx) => terapkanReklasTipe(tx, rows, { id: "script", name: "Skrip reklas jenis barang" }), { timeout: 60000 });
  console.log(`DISIMPAN: ${n} jurnal reklas`);
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
