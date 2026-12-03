import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { savePerson, type Scope } from "@/lib/borongan";
import { createShipment } from "@/lib/boronganFlow";
import { saveItemRecord } from "@/lib/items";
import { locationSettings, qtyAt } from "@/lib/stock";
import { diagnosaBahan, diagnosaBarangMasuk } from "@/lib/diagnosaBahan";

vi.mock("@/lib/push", async (orig) => ({ ...(await orig<typeof import("@/lib/push")>()), sendPush: vi.fn(async () => ({ sent: 0, removed: 0, failed: 0, users: 0 })) }));

const all: Scope = { all: true, owner: true, backup: true, pointIds: [], personId: null, taskIds: null };
const tag = Date.now().toString(36).slice(-4).toUpperCase();

describe("Cat kiloan: barang masuk laporan belum tertaut vs KRM borongan", () => {
  let actor: { id: string; name: string };
  const c = {} as { point: { id: string; locationId: string }; div: string; bahan: string; taskColor: string; raw: string; shift: string };

  beforeAll(async () => {
    const u = await prisma.user.findUniqueOrThrow({ where: { username: "owner" } });
    actor = { id: u.id, name: u.name };
    const div = await prisma.division.create({ data: { code: `CK${tag}`, name: `Cat ${tag}` } });
    const loc = await prisma.location.create({ data: { code: `LCK${tag}`, name: `Titik CK ${tag}` } });
    const point = await prisma.boronganPoint.create({ data: { code: `CK${tag}`, name: `Titik CK ${tag}`, locationId: loc.id } });
    const bahan = await saveItemRecord({ name: `Cat kiloan CK ${tag}`, type: "BAHAN_BAKU", category: "Bahan Pendukung", unit: "kg", hppUnit: "gram", hppFactor: 1000, minStock: 0, price: 50000, openingQty: 5, divisionId: div.id }, actor);
    const out = await saveItemRecord({ name: `Cat plastik CK ${tag}`, type: "BARANG_DALAM_PROSES", category: "Barang Setengah Jadi", unit: "pcs", hppFactor: 1, minStock: 0, price: 100, openingQty: 0 }, actor);
    const task = await prisma.pieceTask.create({ data: { code: `CKC${tag}`, name: `Cat plastik CK${tag} merah`, divisionId: div.id, ratePerPcs: 15n, workerRate: 13n, coordinatorRate: 2n, driverRate: 0n, outputItemId: out.id, resultAtReceipt: true, inputs: { create: [{ itemId: bahan.id, qty: 1 }] } } });
    await savePerson({ name: `A CK ${tag}`, role: "PEKERJA", pointId: point.id }, actor, all);
    Object.assign(c, { point, div: div.id, bahan: bahan.id, taskColor: task.id, raw: (await locationSettings(prisma)).raw!, shift: (await prisma.shift.findFirstOrThrow()).id });
  });
  afterAll(async () => {
    await prisma.boronganPerson.updateMany({ where: { pointId: c.point.id }, data: { active: false } });
    await prisma.boronganPoint.update({ where: { id: c.point.id }, data: { active: false } });
    await prisma.pieceTask.update({ where: { id: c.taskColor }, data: { active: false } });
  });

  it("stok gudang 5 kg < kiriman 12 kg: ditolak; setelah ada barang masuk laporan belum tertaut 10 kg: lolos (saldo −7 sementara) dan diagnosa menjelaskan", async () => {
    const send = () => createShipment({ date: "2026-12-01", mode: "LANGSUNG", pointIds: [c.point.id], tasks: [{ taskId: c.taskColor, qty: 0 }], support: [{ itemId: c.bahan, qty: 12 }] }, actor, all);
    await expect(send()).rejects.toThrow(/tidak cukup/);
    expect(await qtyAt(prisma, c.bahan, c.raw)).toBe(5);

    const rep = await prisma.shiftReport.create({ data: { date: new Date("2026-12-01T00:00:00Z"), shiftId: c.shift, divisionId: c.div, createdBy: "uji", work: {} } });
    await prisma.shiftReceipt.create({ data: { number: `BMK-CK${tag}`, reportId: rep.id, divisionId: c.div, itemId: c.bahan, qty: 10, supplierName: "Toko uji", receivedAt: new Date("2026-12-01T05:00:00Z"), createdBy: "uji" } });

    // tidak cukup walau ditambah barang masuk (5 + 10 = 15 ≥ 12 → lolos; 20 kg tetap ditolak)
    await expect(createShipment({ date: "2026-12-01", mode: "LANGSUNG", pointIds: [c.point.id], tasks: [{ taskId: c.taskColor, qty: 0 }], support: [{ itemId: c.bahan, qty: 20 }] }, actor, all)).rejects.toThrow(/tidak cukup/);
    await send();
    expect(await qtyAt(prisma, c.bahan, c.raw)).toBe(-7);
    const krm = await prisma.stockMovement.findFirstOrThrow({ where: { itemId: c.bahan, ref: { startsWith: "KRM:" } } });
    expect(krm.note).toMatch(/menunggu 10 kg barang masuk laporan/);

    const d = (await diagnosaBahan(prisma, { skus: [], nama: `Cat kiloan CK ${tag}` }))[0];
    expect(d).toMatchObject({ saldoGudang: -7, pendingQty: 10, perkiraanFisik: 3, hppFactor: 1000, unit: "kg" });
    expect(d.vonis.join("\n")).toMatch(/BELUM TERTAUT/);
    expect(d.vonis.join("\n")).toMatch(/minus hanya karena belum ditautkan/);

    const bm = await diagnosaBarangMasuk(prisma, { divisi: `Cat ${tag}`, terakhir: 3 });
    expect(bm.laporan[0].barangMasuk[0]).toMatchObject({ nomor: `BMK-CK${tag}`, qty: 10, tertaut: null, mutasiStok: false });
    expect(bm.laporan[0].vonis.join("\n")).toMatch(/belum tertaut/);
    expect(bm.belumTertaut.find((x) => x.divisi === `Cat ${tag}`)?.jumlah).toBe(1);
  });
});
