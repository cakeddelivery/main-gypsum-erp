import type { Prisma, PrismaClient } from "@prisma/client";
import { boronganLocationIds, locationSettings } from "./stock";
import { refGroup } from "./rekonPersediaan";

/**
 * Diagnosis READ-ONLY barang yang stoknya minus di gudang utama (GBB / WIP / GBJ): dari mana saja saldo lokasi itu terbentuk
 * (masuk / keluar per jenis referensi: LPH laporan shift, KRM kiriman, PND penerimaan divisi, JUAL, BATAL, ...), apakah barang yang SAMA plus di
 * titik borongan / driver / divisi, dan barang lain pada seri yang sama (nama berbagi kata varian) yang plus di gudang itu.
 * Hanya SELECT; usulan koreksinya dijalankan lewat koreksi:lokasi-stok (--titik) atau opname (koreksi:stok-minus).
 */
type Db = PrismaClient | Prisma.TransactionClient;
const EPS = 0.0005;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

export type MinusFlow = { group: string; masuk: number; keluar: number };
export type MinusDiag = {
  sku: string; name: string; type: string; lokasi: string; qty: number;
  /** Masuk / keluar di lokasi ini per jenis referensi (transfer masuk/keluar dihitung juga) */
  flows: MinusFlow[];
  /** Saldo plus barang yang sama di lokasi lain */
  plusDiLain: { lokasi: string; qty: number; borongan: boolean }[];
  /** Barang lain sebangsa (kata nama yang sama) yang plus di lokasi ini */
  serupa: { sku: string; name: string; qty: number }[];
  penyebab: "TITIK_PLUS" | "BARANG_SERUPA" | "HASIL_BELUM_TERCATAT";
  saran: string;
};

export async function diagnosaMinus(db: Db, onlySku?: (sku: string) => boolean): Promise<MinusDiag[]> {
  const locs = await locationSettings(db);
  const gud = new Set([locs.raw, locs.wip, locs.finished].filter((x): x is string => !!x));
  const borongan = await boronganLocationIds(db);
  const names = new Map((await db.location.findMany({ select: { id: true, name: true } })).map((l) => [l.id, l.name]));
  const mvs = await db.stockMovement.findMany({ select: { itemId: true, qty: true, ref: true, fromLocationId: true, toLocationId: true } });
  const bal = new Map<string, Map<string, number>>(); // item → lokasi → qty
  const flow = new Map<string, Map<string, { masuk: number; keluar: number }>>(); // `${item}|${lok}` → grup
  const add = (item: string, loc: string, q: number, g: string) => {
    const m = bal.get(item) ?? new Map<string, number>(); m.set(loc, (m.get(loc) ?? 0) + q); bal.set(item, m);
    const f = flow.get(`${item}|${loc}`) ?? new Map<string, { masuk: number; keluar: number }>();
    const c = f.get(g) ?? { masuk: 0, keluar: 0 }; if (q > 0) c.masuk += q; else c.keluar -= q; f.set(g, c); flow.set(`${item}|${loc}`, f);
  };
  for (const m of mvs) {
    const q = Number(m.qty), g = refGroup(m.ref);
    if (m.toLocationId) add(m.itemId, m.toLocationId, q, g);
    if (m.fromLocationId) add(m.itemId, m.fromLocationId, -q, g);
  }
  const negIds = [...bal].filter(([, per]) => [...per].some(([l, q]) => gud.has(l) && q < -EPS)).map(([id]) => id);
  const items = await db.item.findMany({ select: { id: true, sku: true, name: true, type: true } });
  const byId = new Map(items.map((i) => [i.id, i]));
  const words = (n: string) => n.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !["pcs", "box", "isi", "paket", "single", "pack"].includes(w));
  const out: MinusDiag[] = [];
  for (const id of negIds) {
    const it = byId.get(id)!;
    if (onlySku && !onlySku(it.sku)) continue;
    const per = bal.get(id)!;
    for (const [loc, q] of per) {
      if (!gud.has(loc) || q >= -EPS) continue;
      const plusDiLain = [...per].filter(([l, x]) => l !== loc && x > EPS).map(([l, x]) => ({ lokasi: names.get(l) ?? l, qty: r3(x), borongan: borongan.has(l) }));
      const w = words(it.name);
      const serupa = items.filter((o) => o.id !== id && w.length && w.every((x) => words(o.name).includes(x)) && (bal.get(o.id)?.get(loc) ?? 0) > EPS).map((o) => ({ sku: o.sku, name: o.name, qty: r3(bal.get(o.id)!.get(loc)!) }));
      const f = [...(flow.get(`${id}|${loc}`) ?? new Map())].map(([group, c]) => ({ group, masuk: r3(c.masuk), keluar: r3(c.keluar) })).sort((a, b) => b.masuk + b.keluar - (a.masuk + a.keluar));
      const need = -q;
      const titik = plusDiLain.filter((p) => p.borongan).reduce((a, p) => a + p.qty, 0);
      const penyebab: MinusDiag["penyebab"] = titik > EPS ? "TITIK_PLUS" : serupa.length ? "BARANG_SERUPA" : "HASIL_BELUM_TERCATAT";
      const saran = penyebab === "TITIK_PLUS"
        ? `Titik/driver memegang ${r3(titik)} pcs barang ini sedangkan gudang minus ${r3(need)}: pengeluaran ke titik tercatat tanpa penerimaan di gudang. npm run koreksi:lokasi-stok -- --titik (pratinjau) memindahkan ${r3(Math.min(need, titik))} dari titik ke gudang (total tidak berubah)`
        : penyebab === "BARANG_SERUPA"
          ? `Ada barang sebangsa yang plus di lokasi yang sama (${serupa.map((s) => s.sku).join(", ")}): hasil kemungkinan tercatat di barang lain; tinjau lalu pindahkan lewat Stok → Mutasi (TRANSFER antar barang tidak ada; gunakan penyesuaian/koreksi oleh Owner)`
          : `Tidak ada saldo plus di tempat lain: hasil produksi/penerimaan ${r3(need)} belum tercatat (laporan shift tanpa hasil, atau pengeluaran lebih besar dari catatan masuk). Catat penerimaannya, atau opname (npm run koreksi:stok-minus) bila stok fisik memang sudah ada`;
      out.push({ sku: it.sku, name: it.name, type: it.type, lokasi: names.get(loc) ?? loc, qty: r3(q), flows: f, plusDiLain, serupa, penyebab, saran });
    }
  }
  return out.sort((a, b) => a.sku.localeCompare(b.sku));
}
