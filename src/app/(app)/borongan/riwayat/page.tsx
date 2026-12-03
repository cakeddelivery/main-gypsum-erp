import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePerm } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { dateOnly, fmtDay } from "@/lib/time";
import { STATE_LABEL, shipmentViews } from "@/lib/boronganFlow";
import { HANDOVER_LABEL } from "@/lib/borongan";
import { Badge, Empty, PageHeader } from "@/components/ui";
import { Paged } from "@/components/Paged";
import { canSeeHistory } from "./access";
import { packingDivisionId, receiverOf, receivingDivisionIds } from "@/lib/boronganReceipt";

export const metadata = { title: "Riwayat pengiriman borongan" };
const f = (n: number) => n.toLocaleString("id-ID");
const TONE = { DI_PEKERJA: "amber", SEBAGIAN: "amber", SELESAI: "green" } as const;

/** Riwayat kiriman borongan: dikirim / diterima / reject / selisih per kiriman, plus serah terima alur lama */
export default async function RiwayatPage({ searchParams }: { searchParams: Promise<{ div?: string; dari?: string; sampai?: string }> }) {
  const sp = await searchParams;
  const user = await requirePerm("borongan.view", "borongan.point", "borongan.manage");
  if (!(await canSeeHistory(user))) notFound();
  const isD = (x?: string) => !!x && /^\d{4}-\d{2}-\d{2}$/.test(x);
  const [packingId, receivers] = await Promise.all([packingDivisionId(), receivingDivisionIds()]);
  const divs = await prisma.division.findMany({ where: { id: { in: receivers } }, orderBy: { code: "asc" }, select: { id: true, name: true } });
  const divName = new Map(divs.map((d) => [d.id, d.name.replace(/^Divisi /, "")]));
  // Divisi PENERIMA tiap kiriman (Assembling → Packing; Cat Plastik → Assembling; Cat Giftbox → Giftbox), dasar filter laporan penerimaan
  const receiversOf = (s: { tasks: { name: string; divisionId: string | null }[] }) => [...new Set(s.tasks.map((t) => receiverOf(t, packingId)).filter((x): x is string => !!x))];
  const [all, old] = await Promise.all([
    shipmentViews({ ...(isD(sp.dari) || isD(sp.sampai) ? { date: { ...(isD(sp.dari) ? { gte: dateOnly(sp.dari!) } : {}), ...(isD(sp.sampai) ? { lte: dateOnly(sp.sampai!) } : {}) } } : {}) }, 300),
    prisma.boronganHandover.findMany({ where: { kind: "KIRIM" }, include: { point: true, lines: true }, orderBy: { date: "desc" }, take: 200 }),
  ]);
  const list = sp.div ? all.filter((s) => receiversOf(s).includes(sp.div!)) : all;
  return (
    <div className="space-y-5">
      <PageHeader title="Riwayat pengiriman" subtitle="Ketuk nomor kiriman untuk melihat pembagian, setoran per pekerja, pengambilan, dan selisih. Filter per divisi penerima & tanggal." />
      <form className="flex flex-wrap items-end gap-2">
        <label><span className="label">Divisi penerima</span><select name="div" defaultValue={sp.div ?? ""} className="input"><option value="">Semua divisi</option>{divs.map((d) => <option key={d.id} value={d.id}>{divName.get(d.id)}</option>)}</select></label>
        <label><span className="label">Dari</span><input type="date" name="dari" defaultValue={isD(sp.dari) ? sp.dari : ""} className="input" /></label>
        <label><span className="label">Sampai</span><input type="date" name="sampai" defaultValue={isD(sp.sampai) ? sp.sampai : ""} className="input" /></label>
        <button className="btn-secondary">Tampilkan</button>
      </form>
      {!list.length ? <Empty title="Belum ada kiriman alur baru" /> : (
        <div className="table-wrap">
          <Paged>
            <table className="tbl">
              <thead><tr><th>Kiriman</th><th>Tanggal</th><th>Titik · pekerjaan</th><th>Divisi penerima</th><th className="text-right">Dikirim</th><th className="text-right">Diterima</th><th className="text-right">Reject</th><th className="text-right">Selisih</th><th>Status</th></tr></thead>
              <tbody>
                {list.map((s) => (
                  <tr key={s.id}>
                    <td><Link href={`/borongan/riwayat/${s.id}`} className="font-mono text-xs font-semibold text-brand-700 underline">{s.number}</Link></td>
                    <td>{fmtDay(dateOnly(s.date))}</td>
                    <td className="!whitespace-normal">{s.points.map((p) => p.name).join(", ")} · {s.group}</td>
                    <td>{receiversOf(s).map((id) => divName.get(id) ?? "—").join(", ") || "—"}</td>
                    <td className="text-right tabular-nums">{f(s.totals.sent)}</td>
                    <td className="text-right tabular-nums">{f(s.totals.received)}</td>
                    <td className="text-right tabular-nums">{f(s.totals.reject)}</td>
                    <td className="text-right tabular-nums">{s.totals.gap == null ? <span className="text-slate-400">—</span> : s.totals.gap ? <b className="text-rose-700">−{f(s.totals.gap)}</b> : "0"}</td>
                    <td>{s.cancelled ? <Badge tone="gray">Dibatalkan</Badge> : s.waitingSupport ? <Badge tone="amber">Menunggu bahan pendukung</Badge> : <Badge tone={TONE[s.state]}>{STATE_LABEL[s.state]}</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Paged>
        </div>
      )}
      {old.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-bold uppercase tracking-wide text-slate-500">Alur lama (serah terima)</h2>
          <div className="table-wrap">
            <Paged>
              <table className="tbl">
                <thead><tr><th>Nomor</th><th>Tanggal</th><th>Titik</th><th>Jenis</th><th className="text-right">Baris barang</th><th>Status</th></tr></thead>
                <tbody>
                  {old.map((h) => (
                    <tr key={h.id}>
                      <td className="font-mono text-xs">{h.number}</td>
                      <td>{fmtDay(h.date)}</td>
                      <td>{h.point.name}</td>
                      <td>{HANDOVER_LABEL[h.kind]}</td>
                      <td className="text-right tabular-nums">{h.lines.length}</td>
                      <td><Badge tone={h.status === "DITERIMA" ? "green" : h.status === "DIBATALKAN" ? "gray" : "amber"}>{h.status === "DITERIMA" ? "Diterima" : h.status === "DIBATALKAN" ? "Dibatalkan" : "Belum diterima"}</Badge></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Paged>
          </div>
        </section>
      )}
    </div>
  );
}
