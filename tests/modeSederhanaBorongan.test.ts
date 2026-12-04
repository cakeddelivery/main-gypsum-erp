import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";

vi.mock("@/lib/modeSederhana", async (orig) => ({ ...(await orig<typeof import("@/lib/modeSederhana")>()), modeSederhana: vi.fn(async () => true), recordMovementSederhana: vi.fn(async () => undefined) }));
vi.mock("@/lib/push", async (orig) => ({ ...(await orig<typeof import("@/lib/push")>()), sendPush: vi.fn(async () => ({ sent: 0, removed: 0, failed: 0, users: 0 })) }));

import { savePerson, type Scope } from "@/lib/borongan";
import { createShipment, receiveByColor, saveWorkReport } from "@/lib/boronganFlow";
import { saveItemRecord } from "@/lib/items";

const all: Scope = { all: true, owner: true, backup: true, pointIds: [], personId: null, taskIds: null };
const tag = Date.now().toString(36).slice(-4).toUpperCase();

describe("Mode sederhana: borongan hanya catatan (tanpa mutasi stok / jurnal, tidak diblokir stok)", () => {
  let actor: { id: string; name: string };
  const c = {} as { point: { id: string; locationId: string }; div: string; bahan: string; outColor: string; taskColor: string; w: string };
  beforeAll(async () => {
    const u = await prisma.user.findUniqueOrThrow({ where: { username: "owner" } });
    actor = { id: u.id, name: u.name };
    const div = await prisma.division.create({ data: { code: `MB${tag}`, name: `MBorong ${tag}` } });
    const loc = await prisma.location.create({ data: { code: `LMB${tag}`, name: `Titik MB ${tag}` } });
    const point = await prisma.boronganPoint.create({ data: { code: `MB${tag}`, name: `Titik MB ${tag}`, locationId: loc.id } });
    const bahan = await saveItemRecord({ name: `Bahan Cat MB ${tag}`, type: "BAHAN_BAKU", category: "Bahan Pendukung", unit: "pcs", hppFactor: 1, minStock: 0, price: 100, openingQty: 5 }, actor);
    const out = await saveItemRecord({ name: `Cat plastik MB ${tag}`, type: "BARANG_DALAM_PROSES", category: "Barang Setengah Jadi", unit: "pcs", hppFactor: 1, minStock: 0, price: 100, openingQty: 0 }, actor);
    const task = await prisma.pieceTask.create({ data: { code: `MBC${tag}`, name: `Cat plastik MB${tag} merah`, divisionId: div.id, ratePerPcs: 15n, workerRate: 13n, coordinatorRate: 2n, driverRate: 0n, outputItemId: out.id, resultAtReceipt: true, inputs: { create: [{ itemId: bahan.id, qty: 1 }] } } });
    const w = await savePerson({ name: `A MB ${tag}`, role: "PEKERJA", pointId: point.id }, actor, all);
    Object.assign(c, { point, div: div.id, bahan: bahan.id, outColor: out.id, taskColor: task.id, w: w.id });
  });
  afterAll(async () => {
    await prisma.boronganPerson.updateMany({ where: { pointId: c.point.id }, data: { active: false } });
    await prisma.boronganPoint.update({ where: { id: c.point.id }, data: { active: false } });
    await prisma.pieceTask.update({ where: { id: c.taskColor }, data: { active: false } });
  });

  it("kirim bahan melebihi stok, lapor hasil, terima: tersimpan tanpa mutasi stok baru dan tanpa jurnal borongan", async () => {
    const mv0 = await prisma.stockMovement.count({ where: { itemId: { in: [c.bahan, c.outColor] } } });
    const j0 = await prisma.journal.count({ where: { source: "BORONGAN" } });
    // stok gudang bahan hanya 5, kiriman 50 → tidak diblokir
    const s = await createShipment({ date: "2027-12-02", mode: "LANGSUNG", pointIds: [c.point.id], tasks: [{ taskId: c.taskColor, qty: 0 }], support: [{ itemId: c.bahan, qty: 50 }] }, actor, all);
    expect(s.number).toMatch(/^KRM/);
    await saveWorkReport(s.id, c.point.id, [{ workerId: c.w, taskId: c.taskColor, good: 60, reject: 0 }], true, actor, all);
    await receiveByColor(s.id, c.point.id, [{ taskId: c.taskColor, qty: 60, reject: 5 }], actor, all);
    const cnt = await prisma.boronganPickupCount.findFirstOrThrow({ where: { taskId: c.taskColor, pickup: { shipmentId: s.id } } });
    expect(cnt).toMatchObject({ qty: 60, reject: 5 }); // hitungan penerimaan tersimpan sebagai catatan
    expect(await prisma.stockMovement.count({ where: { itemId: { in: [c.bahan, c.outColor] } } })).toBe(mv0);
    expect(await prisma.journal.count({ where: { source: "BORONGAN" } })).toBe(j0);
  });
});
