import { requirePerm } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { stokGudangSederhana } from "@/lib/stokSederhana";
import { ITEM_TYPE_LABEL } from "@/lib/stock";
import { idr } from "@/lib/money";
import { fmtDay } from "@/lib/time";
import { Badge, Card, Empty, PageHeader, Stat } from "@/components/ui";

export const metadata = { title: "Stok Gudang" };
type SP = { jenis?: string };

export default async function StokSederhanaPage({ searchParams }: { searchParams: Promise<SP> }) {
  await requirePerm("stock.view");
  const sp = await searchParams;
  const r = await stokGudangSederhana(prisma);
  const jenis = Object.keys(ITEM_TYPE_LABEL).includes(sp.jenis ?? "") ? sp.jenis! : "";
  const baris = jenis ? r.baris.filter((b) => b.type === jenis) : r.baris;
  const nilai = baris.reduce((s, b) => s + b.nilai, 0);
  return (
    <div className="space-y-5">
      <PageHeader title="Stok Gudang" subtitle="Sederhana: hitungan fisik terakhir (laporan akhir shift) + masuk − keluar sesudahnya. Nilai = jumlah × harga beli terakhir." actions={
        <form className="flex items-center gap-2"><select name="jenis" defaultValue={jenis} className="input w-auto"><option value="">Semua jenis</option>{Object.entries(ITEM_TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select><button className="btn-secondary btn-sm">Tampilkan</button></form>} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Nilai stok" value={idr(nilai)} hint={`${baris.length} barang`} />
        <Stat label="Belum pernah dihitung" value={String(baris.filter((b) => b.status === "BELUM_DIHITUNG").length)} tone="amber" hint="memakai stok sistem" />
        <Stat label="Tanpa harga beli" value={String(baris.filter((b) => b.qty > 0 && b.hargaTerakhir === 0).length)} tone="red" hint="nilai dihitung 0" />
      </div>
      <Card title="Per barang">
        {baris.length === 0 ? <Empty title="Belum ada stok" /> : (
          <div className="table-wrap"><table className="tbl">
            <thead><tr><th>Barang</th><th>Divisi</th><th className="num">Hitungan terakhir</th><th>Tanggal · penghitung</th><th className="num">Masuk</th><th className="num">Keluar</th><th className="num">Stok</th><th className="num">Harga beli</th><th className="num">Nilai</th></tr></thead>
            <tbody>{baris.map((b) => (
              <tr key={b.itemId}><td>{b.name}{b.rendah && <Badge tone="amber">rendah</Badge>}</td><td className="text-xs">{b.divisiHitung ?? b.divisi ?? "—"}</td>
                <td className="num">{b.hitungan != null ? `${b.hitungan} ${b.unit}` : <Badge tone="gray">belum dihitung</Badge>}</td>
                <td className="text-xs">{b.tglHitung ? `${fmtDay(new Date(`${b.tglHitung}T00:00:00Z`))} · ${b.penghitung ?? "-"}` : "—"}</td>
                <td className="num">{b.masuk || ""}</td><td className="num">{b.keluar || ""}</td><td className="num font-semibold">{b.qty} {b.unit}</td>
                <td className="num">{b.hargaTerakhir ? idr(b.hargaTerakhir) : "—"}</td><td className="num">{idr(b.nilai)}</td></tr>))}</tbody>
          </table></div>
        )}
      </Card>
    </div>
  );
}
