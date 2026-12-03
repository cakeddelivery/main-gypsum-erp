import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { cashflowBulanan, catatKas, cocokkanSaldo, editKas, hapusKas, hitungAwalMundur, kasMulai, saldoRekening, simpanKategori, simpanRekening, tetapkanSaldoAwal, transferKas } from "@/lib/kas";

const tag = Date.now().toString(36).slice(-5).toUpperCase();
const actor = { id: "t", name: "uji" };
const BULAN = "2031-05"; // bulan jauh agar cashflow terisolasi dari data lain
const T = (d: number) => `${BULAN}-${String(d).padStart(2, "0")}`;

describe("Buku Kas & Bank sederhana", () => {
  const c = {} as { a: string; b: string; masuk: string; keluar: string };
  beforeAll(async () => {
    c.a = (await simpanRekening({ name: `Rek A ${tag}`, kind: "BANK", note: "uji" }, actor)).id;
    c.b = (await simpanRekening({ name: `Dompet B ${tag}`, kind: "EWALLET" }, actor)).id;
    c.masuk = (await simpanKategori({ name: `Penjualan ${tag}`, direction: "MASUK" }, actor)).id;
    c.keluar = (await simpanKategori({ name: `Bahan ${tag}`, direction: "KELUAR" }, actor)).id;
  });

  it("rekening & kategori: nama ganda ditolak; arah kategori valid", async () => {
    await expect(simpanRekening({ name: `rek a ${tag}` }, actor)).rejects.toThrow(/sudah ada/);
    await expect(simpanKategori({ name: "x", direction: "MASUK" }, actor)).rejects.toThrow(/minimal 2/);
    await expect(simpanKategori({ name: `Zzz ${tag}`, direction: "LAIN" }, actor)).rejects.toThrow(/MASUK atau KELUAR/);
  });

  it("tanggal mulai buku: bawaan 2026-12-01; catatan sebelum tanggal mulai ditolak; jumlah & kategori divalidasi", async () => {
    expect(await kasMulai()).toBe("2026-12-01");
    await expect(catatKas({ date: "2026-11-30", rekeningId: c.a, direction: "MASUK", kategoriId: c.masuk, amount: 1000 }, actor)).rejects.toThrow(/sebelum tanggal mulai buku/);
    await expect(catatKas({ date: T(1), rekeningId: c.a, direction: "MASUK", kategoriId: c.masuk, amount: 0 }, actor)).rejects.toThrow(/lebih dari 0/);
    await expect(catatKas({ date: T(1), rekeningId: c.a, direction: "MASUK", kategoriId: c.keluar, amount: 1000 }, actor)).rejects.toThrow(/untuk kas keluar/);
    await expect(catatKas({ date: T(1), rekeningId: c.a, direction: "MASUK", amount: 1000 }, actor)).rejects.toThrow(/Pilih kategori/);
  }, 20000);

  it("saldo = saldo awal + masuk − keluar; transfer tidak masuk cashflow tetapi memindahkan saldo; cashflow per kategori", async () => {
    await catatKas({ date: T(2), rekeningId: c.a, direction: "MASUK", kategoriId: c.masuk, amount: 500000, note: "dana masuk" }, actor);
    await catatKas({ date: T(3), rekeningId: c.a, direction: "KELUAR", kategoriId: c.keluar, amount: 120000 }, actor);
    const t = await transferKas({ date: T(4), dariId: c.a, keId: c.b, amount: 200000, note: "isi dompet" }, actor);
    const [a, b] = await saldoRekening(prisma, { sampai: T(31) }).then((l) => [l.find((x) => x.id === c.a)!, l.find((x) => x.id === c.b)!]);
    expect(a).toMatchObject({ masuk: 500000, keluar: 320000, saldo: 180000 });
    expect(b).toMatchObject({ masuk: 200000, keluar: 0, saldo: 200000 });
    await expect(transferKas({ date: T(4), dariId: c.a, keId: c.a, amount: 1 }, actor)).rejects.toThrow(/berbeda/);
    const cf = await cashflowBulanan(prisma, BULAN);
    // hanya catatan kita di bulan ini: transfer tidak dihitung
    expect(cf.masuk).toBe(500000);
    expect(cf.keluar).toBe(120000);
    expect(cf.bersih).toBe(380000);
    expect(cf.kategori.map((k) => k.nama)).toEqual(expect.arrayContaining([`Penjualan ${tag}`, `Bahan ${tag}`]));
    // edit transfer: jumlah berubah di kedua baris; hapus transfer: dua baris terhapus (soft)
    const rows = await prisma.kasCatatan.findMany({ where: { transferId: t.transferId } });
    expect(rows).toHaveLength(2);
    await editKas(rows[0].id, { amount: 250000 }, actor);
    expect((await prisma.kasCatatan.findMany({ where: { transferId: t.transferId } })).map((r) => Number(r.amount))).toEqual([250000, 250000]);
    expect(await hapusKas(rows[0].id, "salah transfer", actor)).toBe(2);
    expect((await saldoRekening(prisma, { rekeningId: c.b, sampai: T(31) }))[0].saldo).toBe(0);
    await expect(hapusKas(rows[0].id, "lagi", actor)).rejects.toThrow(/sudah dihapus/);
    await expect(hapusKas(rows[1].id, "", actor)).rejects.toThrow(/Alasan/);
  }, 20000);

  it("edit & hapus catatan beraudit (nilai lama → baru); catatan terhapus tetap ada di database dan tidak dihitung", async () => {
    const x = await catatKas({ date: T(6), rekeningId: c.a, direction: "KELUAR", kategoriId: c.keluar, amount: 70000 }, actor);
    const before = (await saldoRekening(prisma, { rekeningId: c.a, sampai: T(31) }))[0].saldo;
    await editKas(x.id, { amount: 90000, note: "koreksi" }, actor);
    expect((await saldoRekening(prisma, { rekeningId: c.a, sampai: T(31) }))[0].saldo).toBe(before - 20000);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "KAS_DIUBAH", entityId: x.id } });
    expect((log.data as { lama: { amount: number }; baru: { amount: number } }).lama.amount).toBe(70000);
    expect((log.data as { baru: { amount: number } }).baru.amount).toBe(90000);
    await hapusKas(x.id, "salah catat", actor);
    expect((await prisma.kasCatatan.findUniqueOrThrow({ where: { id: x.id } })).deletedAt).not.toBeNull();
    expect((await saldoRekening(prisma, { rekeningId: c.a, sampai: T(31) }))[0].saldo).toBe(before + 70000);
    await expect(editKas(x.id, { amount: 1 }, actor)).rejects.toThrow(/sudah dihapus/);
  }, 20000);

  it("cocokkan saldo: selisih = saldo bank − saldo sistem (riwayat tersimpan); hitung saldo awal mundur lalu tetapkan", async () => {
    const [s] = await saldoRekening(prisma, { rekeningId: c.b, sampai: T(31) });
    const r = await cocokkanSaldo({ rekeningId: c.b, saldoReal: s.saldo + 5000, tanggal: T(31) }, actor);
    expect(r.selisih).toBe(5000);
    expect(await prisma.kasCocok.count({ where: { rekeningId: c.b } })).toBe(1);

    // rekening A: catatan aktif s/d T(31): masuk 500000, keluar 120000 (+transfer terhapus tak dihitung). Saldo sekarang di bank = 1.000.000 → awal = 1.000.000 − 500.000 + 120.000
    const m = await hitungAwalMundur(prisma, { rekeningId: c.a, saldoSekarang: 1_000_000, tanggal: T(31) });
    expect(m).toMatchObject({ masuk: 500000, keluar: 120000, awal: 620000 });
    expect(m.rumus).toMatch(/Saldo awal = saldo/);
    await expect(hitungAwalMundur(prisma, { rekeningId: c.a, saldoSekarang: 1, tanggal: "2026-11-30" })).rejects.toThrow(/sebelum tanggal mulai/);
    await tetapkanSaldoAwal(c.a, m.awal, actor);
    const [a] = await saldoRekening(prisma, { rekeningId: c.a, sampai: T(31) });
    expect(a).toMatchObject({ opening: 620000, saldo: 1_000_000 }); // setelah ditetapkan, saldo sistem = saldo bank
    const ok = await cocokkanSaldo({ rekeningId: c.a, saldoReal: 1_000_000, tanggal: T(31) }, actor);
    expect(ok.selisih).toBe(0);
  }, 20000);
});
