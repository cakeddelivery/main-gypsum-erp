/*
 * Impor saldo awal Buku Hutang sederhana. PRATINJAU bawaan; pihak yang sudah ada tidak ditimpa (kecuali --timpa). Tidak ada data nyata di repo.
 *   npm run impor:hutang-sederhana -- --file=~/utang-28nov.csv    CSV di LUAR repo (format koreksi:saldo-utang: pihak,jenis(supplier|modal),sisa,tanggal)
 *   npm run impor:hutang-sederhana -- --erp                         usulan saldo per 28 Nov dari ERP lengkap (koreksi perubahan sesudahnya per pihak) (UTG / pinjaman + pembayaran)
 *   ... --jalankan   menyimpan (jalankan `npm run backup` dulu)    ... --timpa   perbarui saldo awal pihak yang sudah ada
 * Owner dapat mengoreksi saldo per pihak di menu Hutang › Pengaturan sesudahnya.
 */
import fs from "node:fs";
import os from "node:os";
import { prisma } from "../src/lib/db";
import { HUTANG_USULAN_TANGGAL, hutangMulai, imporDariCsv, terapkanImpor, usulanDariErp } from "../src/lib/hutang";

const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const flag = (k: string) => process.argv.includes(`--${k}`);
const rp = (n: number) => `Rp ${Math.round(n).toLocaleString("id-ID")}`;
(async () => {
  const file = arg("file");
  if (!file && !flag("erp")) throw new Error("Pakai --file=~/utang-28nov.csv atau --erp");
  const rows = file ? imporDariCsv(fs.readFileSync(file.replace(/^~/, os.homedir()), "utf8")) : await usulanDariErp(prisma);
  console.log(`${flag("jalankan") ? "MODE SIMPAN" : "PRATINJAU (belum disimpan)"} · tanggal mulai buku hutang ${await hutangMulai()} (usulan ERP dihitung per ${HUTANG_USULAN_TANGGAL}) · sumber ${file ? "CSV" : "ERP"}`);
  for (const r of rows) console.log(`  ${r.pihak.padEnd(34)} ${r.kind.padEnd(9)} ${rp(r.saldo).padStart(16)}${r.sudahAda ? "  (pihak sudah ada)" : ""}${r.catatan ? `  · ${r.catatan}` : ""}`);
  console.log(`  total ${rows.length} pihak · ${rp(rows.reduce((a, r) => a + r.saldo, 0))}`);
  if (!flag("jalankan")) return console.log("\nBila sudah sesuai (setelah npm run backup): tambahkan --jalankan");
  const h = await terapkanImpor(rows, { id: "script", name: "Skrip impor hutang sederhana" }, { timpa: flag("timpa") });
  console.log(`DISIMPAN: ${h.baru} pihak baru, ${h.diperbarui} diperbarui, ${h.dilewati} dilewati (sudah ada)`);
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
