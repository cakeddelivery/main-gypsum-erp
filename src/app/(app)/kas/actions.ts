"use server";
import { z } from "zod";
import { action, bool, int, optStr, str } from "@/lib/action";
import { catatKas, cocokkanSaldo, editKas, hapusKas, setKasMulai, simpanKategori, simpanRekening, tetapkanSaldoAwal, transferKas } from "@/lib/kas";
import { saveProof } from "@/lib/storage";
import { zField } from "@/lib/fieldError";

const PATHS = ["/kas"];
const owner = (role: string) => {
  if (role !== "OWNER") throw new Error("Hanya Owner yang bisa mengubah pengaturan Kas & Bank");
};
const date = (fd: FormData, k = "date") => zField(fd, k, z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Tanggal wajib diisi"));

async function readPhoto(fd: FormData) {
  const file = fd.get("photo");
  if (file && typeof file === "object" && "arrayBuffer" in file && file.size > 0) return { photoPath: await saveProof(Buffer.from(await file.arrayBuffer()), file.type), photoMime: file.type };
  return { photoPath: null, photoMime: null };
}

export const simpanRekeningAction = action("kas.manage", async (fd, user) => {
  owner(user.role);
  const id = optStr(fd, "id");
  await simpanRekening({ id, name: str(fd, "name"), kind: str(fd, "kind"), note: optStr(fd, "note"), active: id ? bool(fd, "active") : true, sortOrder: fd.has("sortOrder") ? int(fd, "sortOrder") : undefined }, user);
  return id ? "Rekening diperbarui" : "Rekening ditambahkan";
}, PATHS);

export const simpanKategoriAction = action("kas.manage", async (fd, user) => {
  owner(user.role);
  const id = optStr(fd, "id");
  await simpanKategori({ id, name: str(fd, "name"), direction: str(fd, "direction"), active: id ? bool(fd, "active") : true }, user);
  return id ? "Kategori diperbarui" : "Kategori ditambahkan";
}, PATHS);

export const setMulaiAction = action("kas.manage", async (fd, user) => {
  owner(user.role);
  const t = await setKasMulai(date(fd, "mulai"), user);
  return `Tanggal mulai buku: ${t}`;
}, PATHS);

export const catatAction = action("kas.manage", async (fd, user) => {
  const direction = zField(fd, "direction", z.enum(["MASUK", "KELUAR"])) as "MASUK" | "KELUAR";
  const c = await catatKas({ date: date(fd), rekeningId: str(fd, "rekeningId"), direction, kategoriId: optStr(fd, "kategoriId"), amount: int(fd, "amount"), note: optStr(fd, "note"), ...(await readPhoto(fd)) }, user);
  return `Tercatat ${c.number}`;
}, PATHS);

export const transferAction = action("kas.manage", async (fd, user) => {
  await transferKas({ date: date(fd), dariId: str(fd, "dariId"), keId: str(fd, "keId"), amount: int(fd, "amount"), note: optStr(fd, "note") }, user);
  return "Transfer tercatat";
}, PATHS);

export const editAction = action("kas.manage", async (fd, user) => {
  await editKas(str(fd, "id"), { date: date(fd), rekeningId: optStr(fd, "rekeningId") ?? undefined, kategoriId: fd.has("kategoriId") ? optStr(fd, "kategoriId") : undefined, amount: int(fd, "amount"), note: optStr(fd, "note") }, user);
  return "Catatan diperbarui (tercatat di audit)";
}, PATHS);

export const hapusAction = action("kas.manage", async (fd, user) => {
  const n = await hapusKas(str(fd, "id"), str(fd, "reason"), user);
  return n > 1 ? "Transfer dihapus (kedua baris, tercatat di audit)" : "Catatan dihapus (tercatat di audit)";
}, PATHS);

export const cocokAction = action("kas.manage", async (fd, user) => {
  const r = await cocokkanSaldo({ rekeningId: str(fd, "rekeningId"), saldoReal: int(fd, "saldoReal"), tanggal: date(fd), note: optStr(fd, "note") }, user);
  return r.selisih === 0 ? `${r.rekening}: saldo sama dengan bank ✓` : `${r.rekening}: selisih Rp ${r.selisih.toLocaleString("id-ID")} (bank − sistem). Periksa catatan yang terlewat / salah.`;
}, PATHS);

export const tetapkanAwalAction = action("kas.manage", async (fd, user) => {
  owner(user.role);
  await tetapkanSaldoAwal(str(fd, "rekeningId"), int(fd, "awal"), user);
  return "Saldo awal ditetapkan";
}, PATHS);
