import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { catatBayar, catatUpah, editBayar, hapusBayar, hapusUpah, rekapBorongan } from "@/lib/boronganSederhana";
import { saldoRekening, simpanRekening } from "@/lib/kas";

const tag = Date.now().toString(36).slice(-5).toUpperCase();
const actor = { id: "t", name: "uji" };
const D = `${2100 + (Date.now() % 800)}-05-10`; // tanggal unik per jalan (DB uji bersama)
const saldoOf = async (id: string) => (await saldoRekening(prisma, { rekeningId: id }))[0].saldo;

describe("Borongan sederhana", () => {
  const c = {} as { w1: string; w2: string; w3: string; koor: string; drv: string; rek: string; task: string };
  beforeAll(async () => {
    const mk = (name: string, role: "PEKERJA" | "KOORDINATOR" | "DRIVER", extra: object = {}) => prisma.boronganPerson.create({ data: { name: `${name} ${tag}`, role, ...extra } });
    c.koor = (await mk("Koor Uji", "KOORDINATOR")).id;
    c.w1 = (await mk("Pekerja A", "PEKERJA", { coordinatorId: c.koor })).id;
    c.w2 = (await mk("Pekerja B", "PEKERJA", { coordinatorId: c.koor })).id;
    c.w3 = (await mk("Pekerja C", "PEKERJA", { noCoordinator: true })).id;
    c.drv = (await mk("Driver Uji", "DRIVER")).id;
    c.rek = (await simpanRekening({ name: `Rek Borongan ${tag}` }, actor)).id;
    c.task = (await prisma.pieceTask.create({ data: { code: `UJI-${tag}`, name: `Tugas Uji ${tag}`, ratePerPcs: 1000n, workerRate: 600n, coordinatorRate: 250n, driverRate: 150n } })).id;
  });

  it("hak per pekerja & penerima; koordinator membawa upah pekerjanya; driver terpisah; tanpa koordinator dibayar langsung", async () => {
    const base = await rekapBorongan(prisma, { dari: D, sampai: D });
    expect(base.hak).toBe(0);
    await catatUpah({ date: D, workerId: c.w1, taskId: c.task, qty: 100, driverId: c.drv }, actor);
    await catatUpah({ date: D, workerId: c.w2, taskId: c.task, qty: 50 }, actor);
    await catatUpah({ date: D, workerId: c.w3, taskId: c.task, qty: 10 }, actor);
    const r = await rekapBorongan(prisma, { dari: D, sampai: D });
    const by = (id: string) => r.penerima.find((p) => p.id === id)!;
    expect(r.pekerja.find((p) => p.id === c.w1)!.upah).toBe(60_000);
    expect(r.pekerja.find((p) => p.id === c.w1)!.lewat).toContain("Koor Uji");
    expect(by(c.koor)).toMatchObject({ titipan: 90_000, fee: 37_500, hak: 127_500 });
    expect(by(c.w3)).toMatchObject({ upahSendiri: 6_000, hak: 6_000 }); // tanpa koordinator: bagian koordinator tidak ada
    expect(by(c.drv)).toMatchObject({ driver: 15_000, hak: 15_000 });
    expect(r.hak).toBe(127_500 + 6_000 + 15_000);
  });

  it("bayar → keluar di Kas & Bank, sisa berkurang; edit mengubah kas; hapus membatalkan kas + sisa kembali", async () => {
    const saldo0 = await saldoOf(c.rek);
    const b = await catatBayar({ date: D, payeeId: c.koor, amount: 100_000, rekeningId: c.rek }, actor);
    expect(b.kasNumber).toMatch(/^KAS-/);
    expect(await saldoOf(c.rek)).toBe(saldo0 - 100_000);
    let k = (await rekapBorongan(prisma, { dari: D, sampai: D })).penerima.find((p) => p.id === c.koor)!;
    expect(k.sisa).toBe(27_500);
    await editBayar(b.id, { amount: 120_000 }, actor);
    expect(await saldoOf(c.rek)).toBe(saldo0 - 120_000);
    await hapusBayar(b.id, "salah catat", actor);
    expect(await saldoOf(c.rek)).toBe(saldo0);
    k = (await rekapBorongan(prisma, { dari: D, sampai: D })).penerima.find((p) => p.id === c.koor)!;
    expect(k.sisa).toBe(127_500);
    await expect(hapusBayar(b.id, "lagi", actor)).rejects.toThrow(/sudah dihapus/);
  });

  it("validasi: tanggal sebelum mulai buku, bukan pekerja, tanpa tarif, alasan hapus wajib; hapus hasil mengurangi hak", async () => {
    await expect(catatUpah({ date: "2020-01-01", workerId: c.w1, taskId: c.task, qty: 1 }, actor)).rejects.toThrow(/sebelum tanggal mulai/);
    await expect(catatUpah({ date: D, workerId: c.koor, taskId: c.task, qty: 1 }, actor)).rejects.toThrow(/pekerja/);
    await expect(catatUpah({ date: D, workerId: c.w3, itemName: "Barang tanpa tarif", qty: 1 }, actor)).rejects.toThrow(/Tarif/);
    const u = await catatUpah({ date: D, workerId: c.w3, itemName: "Barang bebas", workerRate: 1000, qty: 2 }, actor);
    await expect(hapusUpah(u.id, " ", actor)).rejects.toThrow(/Alasan/);
    const sebelum = (await rekapBorongan(prisma, { dari: D, sampai: D })).hak;
    await hapusUpah(u.id, "salah input", actor);
    expect((await rekapBorongan(prisma, { dari: D, sampai: D })).hak).toBe(sebelum - 2_000);
  });
});
