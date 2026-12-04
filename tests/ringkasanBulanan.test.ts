import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { catatKas, simpanKategori, simpanRekening } from "@/lib/kas";
import { catatHutang, simpanPihak } from "@/lib/hutang";
import { ringkasanBulanan, simpanNilaiStokBulan } from "@/lib/ringkasanBulanan";
import { effectivePermissions } from "@/lib/rbac";
const has = (role: "OWNER" | "SUPERVISOR" | "FINANCE" | "ADMIN", p: "ringkasan.view") => effectivePermissions(role, []).has(p);

const tag = Date.now().toString(36).slice(-5).toUpperCase();
const actor = { id: "t", name: "uji" };
const Y = 2100 + (Date.now() % 800); // bulan unik per jalan (DB uji bersama)
const bln = `${Y}-06`, blnLalu = `${Y}-05`;

describe("Ringkasan Bulanan sederhana", () => {
  it("kas masuk/keluar, saldo rekening, hutang & laba sederhana (butuh potret stok bulan ini & lalu)", async () => {
    const rek = await simpanRekening({ name: `Rek Ringkas ${tag}` }, actor);
    const kIn = await simpanKategori({ name: `Penjualan ${tag}`, direction: "MASUK" }, actor);
    const kOut = await simpanKategori({ name: `Beban ${tag}`, direction: "KELUAR" }, actor);
    await catatKas({ date: `${bln}-03`, rekeningId: rek.id, direction: "MASUK", amount: 900_000, kategoriId: kIn.id }, actor);
    await catatKas({ date: `${bln}-04`, rekeningId: rek.id, direction: "KELUAR", amount: 300_000, kategoriId: kOut.id }, actor);
    const pihak = await simpanPihak({ name: `Pihak Ringkas ${tag}`, kind: "SUPPLIER", opening: 500_000 }, actor);
    await catatHutang({ date: `${bln}-05`, pihakId: pihak.id, type: "TAMBAH", amount: 200_000, rekeningId: rek.id }, actor); // pinjaman masuk 200rb
    await catatHutang({ date: `${bln}-06`, pihakId: pihak.id, type: "BAYAR", amount: 100_000, rekeningId: rek.id }, actor);
    const r = await ringkasanBulanan(prisma, bln);
    expect(r.kas).toMatchObject({ masuk: 1_100_000, keluar: 400_000, bersih: 700_000, pinjamanMasuk: 200_000, bayarHutang: 100_000 });
    expect(r.rekening.find((x) => x.id === rek.id)!.saldo).toBe(700_000);
    expect(r.hutang.find((h) => h.nama.includes(`Pihak Ringkas ${tag}`))!.sisa).toBe(600_000);
    expect(r.laba).toBeNull(); // potret stok belum ada
    await prisma.stokNilaiBulan.createMany({ data: [{ bulan: blnLalu, nilai: 1_000_000n, savedBy: "uji" }, { bulan: bln, nilai: 1_250_000n, savedBy: "uji" }] });
    const r2 = await ringkasanBulanan(prisma, bln);
    expect(r2.laba).toBe(700_000 + 250_000);
    expect(r2.labaTanpaHutang).toBe(700_000 + 250_000 - 200_000 + 100_000);
  });

  it("potret nilai stok: bulan depan ditolak, bulan berjalan tersimpan & bisa ditimpa (beraudit); hanya Owner & Supervisor", async () => {
    await expect(simpanNilaiStokBulan(`${Y}-07`, actor)).rejects.toThrow(/belum berjalan/);
    const now = new Date().toISOString().slice(0, 7);
    const a = await simpanNilaiStokBulan(now, actor);
    const b = await simpanNilaiStokBulan(now, actor);
    expect(b.nilai).toBe(a.nilai);
    expect(await prisma.auditLog.count({ where: { action: "STOK_NILAI_BULAN" } })).toBeGreaterThanOrEqual(2);
    expect(has("OWNER", "ringkasan.view")).toBe(true);
    expect(has("SUPERVISOR", "ringkasan.view")).toBe(true);
    expect(has("FINANCE", "ringkasan.view")).toBe(false);
    expect(has("ADMIN", "ringkasan.view")).toBe(false);
  });
});
