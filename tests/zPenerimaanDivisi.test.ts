import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { type Scope } from "@/lib/borongan";
import { packingDivisionId, receiptDiff, receiptItems, receivingDivisionIds, recordDivisionReceipt } from "@/lib/boronganReceipt";
import { locationSettings, qtyAt } from "@/lib/stock";

const tag = Date.now().toString(36).slice(-4).toUpperCase();
const base = { all: false, personId: null, taskIds: [], pointIds: [] as string[] };

describe("Penerimaan hasil borongan per DIVISI PENERIMA", () => {
  const c = {} as { packing: string; assembling: string; giftbox: string; sp: string; cat: string; gb: string; point: { id: string; locationId: string }; tasks: string[]; wip: string };
  beforeAll(async () => {
    const packing = await prisma.division.findFirstOrThrow({ where: { reportTemplate: "PACKING", active: true }, orderBy: { code: "asc" } });
    const assembling = await prisma.division.findFirstOrThrow({ where: { reportTemplate: "ASSEMBLING", active: true } });
    const giftbox = await prisma.division.findFirstOrThrow({ where: { reportTemplate: "GIFTBOX", active: true } });
    const loc = await prisma.location.create({ data: { code: `LPD${tag}`, name: `Titik PD ${tag}` } });
    const point = await prisma.boronganPoint.create({ data: { code: `PD${tag}`, name: `Titik PD ${tag}`, locationId: loc.id } });
    const mk = (name: string) => prisma.item.create({ data: { sku: `ZPD-${name}-${tag}`, name: `${name} ${tag}`, type: "BARANG_DALAM_PROSES", unit: "pcs", avgCost: 100n } });
    const [sp, cat, gb] = await Promise.all([mk("Single Pack PD"), mk("Cat plastik PD"), mk("Cat giftbox PD")]);
    const t1 = await prisma.pieceTask.create({ data: { code: `PDA${tag}`, name: `Assembling PD${tag} Cowok`, divisionId: assembling.id, ratePerPcs: 60n, workerRate: 30n, coordinatorRate: 15n, driverRate: 15n, outputItemId: sp.id } });
    const t2 = await prisma.pieceTask.create({ data: { code: `PDC${tag}`, name: `Cat plastik PD${tag} merah`, divisionId: assembling.id, ratePerPcs: 15n, workerRate: 13n, coordinatorRate: 2n, driverRate: 0n, outputItemId: cat.id } });
    const t3 = await prisma.pieceTask.create({ data: { code: `PDG${tag}`, name: `Cat giftbox PD${tag}`, divisionId: giftbox.id, ratePerPcs: 15n, workerRate: 13n, coordinatorRate: 2n, driverRate: 0n, outputItemId: gb.id } });
    for (const it of [sp, cat, gb]) await prisma.stockMovement.create({ data: { type: "HASIL_PRODUKSI", itemId: it.id, toLocationId: loc.id, qty: 50, unitCost: 100, createdBy: "uji", ref: `HSB:PD${tag}${it.sku}`, date: new Date("2026-12-01T05:00:00Z") } });
    Object.assign(c, { packing: packing.id, assembling: assembling.id, giftbox: giftbox.id, sp: sp.id, cat: cat.id, gb: gb.id, point, tasks: [t1.id, t2.id, t3.id], wip: (await locationSettings(prisma)).wip! });
  });
  afterAll(async () => {
    await prisma.pieceTask.updateMany({ where: { id: { in: c.tasks } }, data: { active: false } });
    await prisma.boronganPoint.update({ where: { id: c.point.id }, data: { active: false } });
  });

  it("Single Pack (tugas Assembling) → penerima Packing; Cat Plastik → Assembling; Cat Giftbox → Giftbox", async () => {
    expect(await packingDivisionId()).toBe(c.packing);
    const names = async (d: string) => (await receiptItems(d)).map((i) => i.id);
    expect(await names(c.packing)).toContain(c.sp);
    expect(await names(c.packing)).not.toContain(c.cat);
    expect(await names(c.assembling)).toContain(c.cat);
    expect(await names(c.assembling)).not.toContain(c.sp);
    expect(await names(c.giftbox)).toContain(c.gb);
    expect(await receivingDivisionIds()).toEqual(expect.arrayContaining([c.packing, c.assembling, c.giftbox]));
  });

  it("anggota Packing mencatat penerimaan Single Pack; anggota Assembling tidak boleh; Owner/pengelola boleh; selisih tampil di blok Packing", async () => {
    const actor = { id: "u", name: "uji" };
    const packingScope: Scope = { ...base, division: { id: c.packing, captain: false, template: "PACKING" }, packing: true };
    const assemblingScope: Scope = { ...base, division: { id: c.assembling, captain: false, template: "ASSEMBLING" } };
    const date = new Date("2026-12-02T00:00:00Z");
    await expect(recordDivisionReceipt({ divisionId: c.packing, date, lines: [{ itemId: c.sp, qty: 10 }] }, actor, assemblingScope)).rejects.toThrow(/divisi penerima/);
    const rec = await recordDivisionReceipt({ divisionId: c.packing, date, lines: [{ itemId: c.sp, qty: 30 }] }, actor, packingScope);
    expect(rec.number).toMatch(/^PND/);
    expect(await qtyAt(prisma, c.sp, c.wip)).toBeGreaterThanOrEqual(30);
    expect(await qtyAt(prisma, c.sp, c.point.locationId)).toBe(20);
    // Packing menolak barang yang bukan penerimaannya (Cat Plastik → Assembling)
    await expect(recordDivisionReceipt({ divisionId: c.packing, date, lines: [{ itemId: c.cat, qty: 5 }] }, actor, packingScope)).rejects.toThrow(/bukan hasil borongan divisi ini/);
    const diff = (await receiptDiff(c.packing, date, date)).find((r) => r.itemId === c.sp)!;
    expect(diff).toMatchObject({ diterima: 30, atPoint: 20 });
    // Assembling menerima Cat Plastik sendiri
    await recordDivisionReceipt({ divisionId: c.assembling, date, lines: [{ itemId: c.cat, qty: 10 }] }, actor, assemblingScope);
    expect((await receiptDiff(c.assembling, date, date)).map((r) => r.itemId)).not.toContain(c.sp);
  });
});
