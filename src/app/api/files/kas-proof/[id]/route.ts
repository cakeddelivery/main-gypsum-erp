import { getUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { proofContentType, readProof } from "@/lib/storage";

/** Foto bukti catatan Buku Kas & Bank bersifat privat: hanya yang boleh melihat menu Kas & Bank */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getUser();
  if (!user || !user.can("kas.view")) return new Response("Forbidden", { status: 403 });
  const { id } = await params;
  const c = await prisma.kasCatatan.findUnique({ where: { id }, select: { photoPath: true, photoMime: true } });
  if (!c?.photoPath) return new Response("Not found", { status: 404 });
  const buf = await readProof(c.photoPath);
  return new Response(new Uint8Array(buf), { headers: { "content-type": proofContentType(buf, c.photoMime), "cache-control": "private, no-store", "content-disposition": "inline" } });
}
