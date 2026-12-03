import type { Role } from "@prisma/client";
import type { Permission } from "./rbac";

export type NavItem = { href: string; label: string; icon: string; perms: Permission[] };

export const NAV: NavItem[] = [
  { href: "/", label: "Dashboard", icon: "home", perms: ["dashboard.view"] },
  { href: "/analitik", label: "Analitik & Advisor", icon: "chart", perms: ["accounting.view"] },
  { href: "/produksi", label: "Produksi", icon: "factory", perms: ["production.view"] },
  { href: "/laporan", label: "Laporan Shift", icon: "report", perms: ["report.view"] },
  { href: "/absensi", label: "Absensi", icon: "clock", perms: ["attendance.view", "attendance.self"] },
  { href: "/stok", label: "Stok & Persediaan", icon: "box", perms: ["stock.view", "stock.request"] },
  { href: "/stok/sederhana", label: "Stok Gudang", icon: "box", perms: ["stock.view"] },
  { href: "/produk", label: "Produk & HPP", icon: "tag", perms: ["product.view"] },
  { href: "/penjualan", label: "Penjualan", icon: "cart", perms: ["sales.view"] },
  { href: "/retur", label: "Retur & Komplain", icon: "retur", perms: ["retur.manage", "refund.request", "refund.approve", "refund.pay"] },
  { href: "/supplier", label: "Supplier", icon: "truck", perms: ["partner.view"] },
  { href: "/pelanggan", label: "Pelanggan", icon: "user", perms: ["partner.view"] },
  { href: "/borongan", label: "Borongan", icon: "users", perms: ["borongan.view"] },
  { href: "/borongan/sederhana", label: "Upah Borongan", icon: "wallet", perms: ["kas.view"] },
  { href: "/karyawan", label: "Karyawan", icon: "users", perms: ["employee.view"] },
  { href: "/kontrak", label: "Kontrak kerja", icon: "book", perms: ["hrd.manage", "payroll.self"] },
  { href: "/gaji", label: "Penggajian", icon: "wallet", perms: ["payroll.view", "payroll.self"] },
  { href: "/kas", label: "Kas & Bank", icon: "wallet", perms: ["kas.view"] },
  { href: "/ringkasan", label: "Ringkasan Bulanan", icon: "chart", perms: ["ringkasan.view"] },
  { href: "/laporan/marketplace-dana", label: "Dana Marketplace", icon: "wallet", perms: ["kas.view"] },
  { href: "/hutang", label: "Hutang", icon: "book", perms: ["kas.view"] },
  { href: "/finance", label: "Transaksi", icon: "inbox", perms: ["finance.view"] },
  { href: "/akuntansi", label: "Akuntansi", icon: "book", perms: ["accounting.view"] },
  { href: "/pengaturan", label: "Pengaturan", icon: "cog", perms: ["settings.manage", "users.manage", "telegram.manage", "audit.view"] },
];

/** Label pendek untuk navigasi bawah (mobile) */
const SHORT_LABEL: Record<string, string> = {
  "/": "Beranda", "/analitik": "Analitik", "/laporan": "Laporan", "/absensi": "Absen", "/stok": "Stok", "/produk": "Produk",
  "/finance": "Transaksi", "/kas": "Kas", "/hutang": "Hutang", "/akuntansi": "Akuntansi", "/gaji": "Gaji", "/karyawan": "Karyawan", "/pengaturan": "Setelan", "/borongan": "Borongan", "/penjualan": "Jual", "/retur": "Retur",
};

/** 5 menu prioritas per role untuk navigasi bawah di layar HP (urut kiri → kanan) */
export const PRIORITY_NAV: Record<Role, string[]> = {
  OWNER: ["/", "/finance", "/produksi", "/analitik", "/gaji"],
  FINANCE: ["/", "/finance", "/akuntansi", "/gaji", "/analitik"],
  ADMIN: ["/", "/produksi", "/stok", "/absensi", "/finance"],
  ADMIN_PRODUKSI: ["/", "/produksi", "/laporan", "/absensi", "/stok"],
  ADMIN_MARKETPLACE: ["/", "/finance", "/stok", "/produk", "/absensi"],
  KAPTEN_DIVISI: ["/", "/produksi", "/laporan", "/absensi", "/stok"],
  SUPERVISOR: ["/", "/produksi", "/absensi", "/laporan", "/stok"],
  PIC_CONTENT: ["/", "/produk", "/absensi", "/gaji"],
  OPERATOR: ["/", "/produksi", "/absensi", "/laporan", "/gaji"],
  KOORDINATOR: ["/borongan"],
  DRIVER: ["/borongan"],
};

export const BOTTOM_NAV_SIZE = 5;

/**
 * Pengguna yang boleh membuat laporan shift: navigasi bawah = 4 menu + tombol "+ Laporan" di tengah.
 * Menu Produksi pindah ke menu samping (Menu lainnya) untuk memberi tempat.
 */
export function bottomNavWithReport(role: Role, can: (p: Permission) => boolean) {
  return bottomNavFor(role, can, { exclude: ["/produksi"], size: 4 });
}

/**
 * Menu navigasi bawah: menu prioritas role yang diizinkan; bila ada yang tidak diizinkan
 * (override hak akses), sisa slot diisi menu lain yang diizinkan sesuai urutan menu utama.
 */
export function bottomNavFor(role: Role, can: (p: Permission) => boolean, opts: { exclude?: string[]; size?: number } = {}) {
  const size = opts.size ?? BOTTOM_NAV_SIZE;
  const allowed = NAV.filter((n) => n.perms.some(can) && !opts.exclude?.includes(n.href));
  const byHref = new Map(allowed.map((n) => [n.href, n]));
  const picked = PRIORITY_NAV[role].map((h) => byHref.get(h)).filter((n): n is NavItem => !!n);
  // Kontrak kerja hanya di menu samping (tidak mengisi slot navigasi bawah)
  for (const n of allowed) if (picked.length < size && !picked.includes(n) && n.href !== "/kontrak") picked.push(n);
  return picked.slice(0, size).map((n) => ({ href: n.href, label: SHORT_LABEL[n.href] ?? n.label, icon: n.icon }));
}

/** Portal koordinator titik: tab Borongan langsung di navigasi bawah */
export const COORDINATOR_NAV = [
  { href: "/borongan?tab=kiriman", label: "Kiriman", icon: "truck" },
  { href: "/borongan?tab=stok", label: "Stok", icon: "box" },
  { href: "/borongan?tab=klaim", label: "Klaim Upah", icon: "wallet" },
  { href: "/borongan?tab=orang", label: "Orang", icon: "users" },
];
