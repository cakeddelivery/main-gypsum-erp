import Link from "next/link";
import { requirePerm } from "@/lib/auth";
import { modeSederhana } from "@/lib/modeSederhana";
import { Badge, Card, PageHeader } from "@/components/ui";
import { ActionForm, Submit } from "@/components/ActionForm";
import { saveModeSederhana } from "./actions";

export const metadata = { title: "Mode sederhana" };

export default async function ModeSederhanaPage() {
  const user = await requirePerm("settings.manage");
  const on = await modeSederhana();
  const owner = user.role === "OWNER";
  return (
    <div className="space-y-5">
      <PageHeader title="Mode sederhana" subtitle="ERP sebagai catatan: satu input salah tidak menjalar ke stok & jurnal" actions={<Link href="/pengaturan" className="btn-secondary">← Pengaturan</Link>} />
      <Card title="Status">
        <p className="mb-3 flex items-center gap-2 text-sm">Mode sederhana saat ini: {on ? <Badge tone="green">NYALA</Badge> : <Badge tone="gray">MATI</Badge>}</p>
        <ul className="mb-4 list-disc space-y-1 pl-5 text-sm text-slate-600">
          <li>Laporan shift, penjualan, barang masuk, dan kirim/setoran borongan <b>tidak diblokir</b> oleh cek stok minus, resep, atau harga 0.</li>
          <li>Semuanya <b>tidak membuat mutasi stok atau jurnal otomatis</b>: hanya tersimpan sebagai catatan.</li>
          <li>Absensi dan laporan shift tetap berjalan seperti biasa. Data dan jurnal lama tidak diubah atau dihapus.</li>
          <li>Bisa dimatikan lagi kapan saja (data yang dicatat saat mode menyala tetap berupa catatan, tidak diposting mundur).</li>
        </ul>
        {owner ? (
          <ActionForm action={saveModeSederhana} confirm={on ? "Matikan mode sederhana? Alur stok & jurnal otomatis berjalan lagi untuk input berikutnya." : "Nyalakan mode sederhana? Input berikutnya hanya tersimpan sebagai catatan (tanpa mutasi stok / jurnal)."}>
            <input type="hidden" name="on" value={on ? "false" : "true"} />
            <Submit className={on ? "btn-secondary" : "btn-primary"} pendingText="Menyimpan…">{on ? "Matikan mode sederhana" : "Nyalakan mode sederhana"}</Submit>
          </ActionForm>
        ) : <p className="text-sm text-slate-500">Hanya Owner yang bisa mengubah mode ini.</p>}
      </Card>
    </div>
  );
}
