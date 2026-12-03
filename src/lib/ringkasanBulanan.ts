import type { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { audit } from "./audit";
import { cashflowBulanan, saldoRekening, type SaldoRekening, type CashflowKategori } from "./kas";
import { rekapHutang } from "./hutang";
import { laporanMarketplace } from "./marketplaceSederhana";
import { stokGudangSederhana } from "./stokSederhana";
import { dateStr } from "./time";

/**
 * RINGKASAN BULANAN (mode sederhana, Owner & Supervisor), baca-saja: kas masuk/keluar bulan itu, saldo semua rekening + saldo tertahan marketplace,
 * nilai stok gudang, daftar hutang & piutang, dan laba sederhana = masuk − keluar ± perubahan nilai stok.
 * Nilai stok akhir bulan disimpan sebagai potret (StokNilaiBulan) karena stok sederhana dihitung dari kondisi terkini;
 * tanpa potret bulan ini & bulan lalu, laba sederhana belum bisa dihitung (ditampilkan "—").
 */
type Tx = Prisma.TransactionClient | typeof prisma;
type Actor = { id: string; name: string };
export class RingkasanError extends Error {}
const bulanRe = /^\d{4}-\d{2}$/;
const sebelum = (b: string) => { const [y, m] = b.split("-").map(Number); const d = new Date(Date.UTC(y, m - 2, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`; };
const akhir = (b: string) => { const [y, m] = b.split("-").map(Number); return `${b}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`; };

export type Ringkasan = {
  bulan: string; sampai: string;
  kas: { masuk: number; keluar: number; bersih: number; kategori: CashflowKategori[]; pinjamanMasuk: number; bayarHutang: number };
  rekening: SaldoRekening[]; totalRekening: number;
  marketplaceTertahan: number;
  stok: { nilaiSekarang: number; akhirBulan: number | null; akhirBulanLalu: number | null; belumDihitung: number; tanpaHarga: number };
  hutang: { nama: string; sisa: number; jatuhTempo: string | null }[]; totalHutang: number;
  piutang: { nama: string; sisa: number; jatuhTempo: string | null; nomor: string }[]; totalPiutang: number;
  /** masuk − keluar + (nilai stok akhir − awal); null bila potret stok belum lengkap */
  laba: number | null;
  /** laba di atas tanpa pinjaman masuk & pembayaran hutang (arus pendanaan) */
  labaTanpaHutang: number | null;
};

export async function ringkasanBulanan(db: Tx = prisma, bulan: string): Promise<Ringkasan> {
  if (!bulanRe.test(bulan)) throw new RingkasanError("Bulan tidak valid (YYYY-MM)");
  const sampai = akhir(bulan);
  const [y, m] = bulan.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1)), end = new Date(Date.UTC(y, m, 1));
  const [cf, rek, mp, stok, hut, snap, pinjam, piutang] = await Promise.all([
    cashflowBulanan(db, bulan),
    saldoRekening(db, { sampai }),
    laporanMarketplace(db, { dari: `${bulan}-01`, sampai }),
    stokGudangSederhana(db),
    rekapHutang(db, { sampai }),
    db.stokNilaiBulan.findMany({ where: { bulan: { in: [bulan, sebelum(bulan)] } } }),
    db.kasCatatan.groupBy({ by: ["refType", "direction"], where: { deletedAt: null, transferId: null, refType: { in: ["HUTANG_TAMBAH", "HUTANG_BAYAR"] }, date: { gte: start, lt: end } }, _sum: { amount: true } }),
    db.receivable.findMany({ where: { date: { lt: end } }, orderBy: { dueDate: "asc" } }),
  ]);
  const aktifRek = rek.filter((r) => r.active || r.saldo !== 0);
  const hutang = hut.pihak.filter((p) => p.sisa !== 0).map((p) => ({ nama: p.name, sisa: p.sisa, jatuhTempo: p.jatuhTempo })).sort((a, b) => b.sisa - a.sisa);
  const pt = piutang.map((r) => ({ nama: r.customer, sisa: Number(r.amount - r.paid), jatuhTempo: r.dueDate ? dateStr(r.dueDate) : null, nomor: r.number })).filter((r) => r.sisa > 0);
  const akhirB = snap.find((s) => s.bulan === bulan), awalB = snap.find((s) => s.bulan === sebelum(bulan));
  const pinjamanMasuk = Number(pinjam.find((x) => x.refType === "HUTANG_TAMBAH" && x.direction === "MASUK")?._sum.amount ?? 0);
  const bayarHutang = Number(pinjam.find((x) => x.refType === "HUTANG_BAYAR" && x.direction === "KELUAR")?._sum.amount ?? 0);
  const dStok = akhirB && awalB ? Number(akhirB.nilai - awalB.nilai) : null;
  const laba = dStok == null ? null : cf.masuk - cf.keluar + dStok;
  return {
    bulan, sampai,
    kas: { masuk: cf.masuk, keluar: cf.keluar, bersih: cf.bersih, kategori: cf.kategori, pinjamanMasuk, bayarHutang },
    rekening: aktifRek, totalRekening: aktifRek.reduce((s, r) => s + r.saldo, 0),
    marketplaceTertahan: mp.total.saldoTertahan,
    stok: { nilaiSekarang: stok.totalNilai, akhirBulan: akhirB ? Number(akhirB.nilai) : null, akhirBulanLalu: awalB ? Number(awalB.nilai) : null, belumDihitung: stok.belumDihitung, tanpaHarga: stok.tanpaHarga },
    hutang, totalHutang: hutang.reduce((s, h) => s + h.sisa, 0),
    piutang: pt, totalPiutang: pt.reduce((s, h) => s + h.sisa, 0),
    laba, labaTanpaHutang: laba == null ? null : laba - pinjamanMasuk + bayarHutang,
  };
}

/** Simpan potret nilai stok sebagai nilai akhir bulan itu (menimpa potret lama, beraudit). Hanya bulan berjalan atau yang sudah lewat. */
export async function simpanNilaiStokBulan(bulan: string, actor: Actor, now: Date = new Date()) {
  if (!bulanRe.test(bulan)) throw new RingkasanError("Bulan tidak valid (YYYY-MM)");
  if (bulan > dateStr(now).slice(0, 7)) throw new RingkasanError("Bulan itu belum berjalan");
  return prisma.$transaction(async (tx) => {
    const nilai = (await stokGudangSederhana(tx)).totalNilai;
    const lama = await tx.stokNilaiBulan.findUnique({ where: { bulan } });
    const row = await tx.stokNilaiBulan.upsert({ where: { bulan }, create: { bulan, nilai: BigInt(nilai), savedBy: actor.name }, update: { nilai: BigInt(nilai), savedBy: actor.name, savedAt: new Date() } });
    await audit(actor, "STOK_NILAI_BULAN", "StokNilaiBulan", row.id, { bulan, lama: lama ? Number(lama.nilai) : null, baru: nilai }, tx);
    return { bulan, nilai };
  });
}
