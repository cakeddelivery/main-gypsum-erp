import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Proyek tiruan di folder sementara: backup.sh asli + pg_dump / openssl tiruan; tanpa database atau jaringan sungguhan */
function proyek(opsi: { opensslGagal?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "bk-"));
  mkdirSync(join(root, "scripts/lib"), { recursive: true });
  copyFileSync("scripts/backup.sh", join(root, "scripts/backup.sh"));
  copyFileSync("scripts/lib/pg-env.sh", join(root, "scripts/lib/pg-env.sh"));
  mkdirSync(join(root, "storage/private"), { recursive: true });
  writeFileSync(join(root, "storage/private/foto.jpg"), "x".repeat(2000));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "pg_dump"), "#!/bin/sh\necho DUMP-TIRUAN\n");
  if (opsi.opensslGagal) writeFileSync(join(bin, "openssl"), "#!/bin/sh\nexit 1\n");
  for (const f of readdirSync(bin)) chmodSync(join(bin, f), 0o755);
  const run = (env: Record<string, string> = {}) =>
    spawnSync("bash", [join(root, "scripts/backup.sh")], { cwd: root, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, DATABASE_URL: "postgresql://u:p@localhost:5432/db", ...env } as unknown as NodeJS.ProcessEnv });
  const ls = (pat: RegExp) => (existsSync(join(root, "backups")) ? readdirSync(join(root, "backups")).filter((f) => pat.test(f)) : []);
  return { root, run, ls };
}
const tua = (root: string, name: string, daysAgo: number) => {
  const p = join(root, "backups", name);
  writeFileSync(p, "tar-lama");
  const t = new Date(Date.now() - daysAgo * 86_400_000);
  utimesSync(p, t, t);
};

describe("backup.sh: hemat disk", () => {
  it("tar foto hanya KEEP terbaru (dump tetap), tar sekali sehari, BACKUP_FILES=0 melewati foto", () => {
    const p = proyek();
    mkdirSync(join(p.root, "backups"));
    for (const [i, d] of ["20200101", "20200102", "20200103"].entries()) tua(p.root, `mg-erp-files-${d}-000000.tar.gz`, 30 - i);
    const r1 = p.run({ BACKUP_FILES_KEEP: "2" });
    expect(r1.status, r1.stderr).toBe(0);
    // KEEP=2: 1 baru + 1 lama terbaru; dua tar lama terlama dibuang
    expect(p.ls(/^mg-erp-files-.*\.tar\.gz$/)).toHaveLength(2);
    expect(p.ls(/^mg-erp-files-20200103/)).toHaveLength(1);
    expect(p.ls(/^mg-erp-2.*\.dump$/)).toHaveLength(1);
    // backup kedua di hari yang sama: dump baru, tar tidak dibuat lagi
    const r2 = p.run({ BACKUP_FILES_KEEP: "2" });
    expect(r2.status, r2.stderr).toBe(0);
    expect(r2.stdout).toMatch(/sudah ada, dilewati/);
    expect(p.ls(/^mg-erp-files-.*\.tar\.gz$/)).toHaveLength(2);
    // BACKUP_FILES=0: tidak ada tar baru
    const q = proyek();
    const r3 = q.run({ BACKUP_FILES: "0" });
    expect(r3.status, r3.stderr).toBe(0);
    expect(q.ls(/\.tar\.gz$/)).toHaveLength(0);
    expect(q.ls(/\.dump$/)).toHaveLength(1);
  });

  it("disk kurang: berhenti dengan pesan jelas (kode 3) sebelum menulis dump/tar", () => {
    const p = proyek();
    const r = p.run({ BACKUP_AVAIL_BYTES: "1000" });
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/DISK TIDAK CUKUP/);
    expect(p.ls(/\.(dump|tar\.gz)$/)).toHaveLength(0);
  });

  it("gagal di tengah (openssl error): folder offsite-* dibersihkan, sisa offsite lama dibuang, tidak ada file setengah jadi", () => {
    const p = proyek({ opensslGagal: true });
    mkdirSync(join(p.root, "backups/offsite-20200101-000000"), { recursive: true });
    writeFileSync(join(p.root, "backups/offsite-20200101-000000/sisa.enc"), "sisa");
    const r = p.run({ BACKUP_TELEGRAM_CHAT_ID: "1", BACKUP_PASSPHRASE: "rahasia", TELEGRAM_BOT_TOKEN: "t" });
    expect(r.status).not.toBe(0);
    expect(p.ls(/^offsite-/)).toHaveLength(0);
  });
});
