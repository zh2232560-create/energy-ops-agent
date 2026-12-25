import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const pad = (value, width = 2) => String(value).padStart(width, "0");

const timestamp = (date) =>
  `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(
    date.getUTCHours(),
  )}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-${pad(date.getUTCMilliseconds(), 3)}`;

export function backupSqlite({
  dbPath = process.env.ENERGY_DB_PATH || path.join(ROOT, "data", "energy-ops.sqlite"),
  backupDir = process.env.BACKUP_DIR || path.join(ROOT, "data", "backups"),
  keep = Number(process.env.BACKUP_KEEP) || 7,
  now = new Date(),
} = {}) {
  const source = path.resolve(dbPath);
  if (!fs.existsSync(source)) {
    throw new Error(`SQLite 数据库不存在：${source}`);
  }
  const destination = path.resolve(backupDir);
  fs.mkdirSync(destination, { recursive: true });

  const stamp = timestamp(now);
  let file = path.join(destination, `energy-ops-${stamp}.sqlite`);
  let suffix = 1;
  while (fs.existsSync(file)) {
    file = path.join(destination, `energy-ops-${stamp}-${suffix}.sqlite`);
    suffix += 1;
  }

  const db = new DatabaseSync(source);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }

  const check = new DatabaseSync(file, { readOnly: true });
  try {
    check.prepare("SELECT 1 AS ok").get();
  } finally {
    check.close();
  }

  const retained = Math.max(1, Number(keep) || 7);
  const backups = fs
    .readdirSync(destination)
    .filter((name) => /^energy-ops-\d{8}-\d{6}-\d{3}(?:-\d+)?\.sqlite$/.test(name))
    .sort()
    .reverse();
  const removed = [];
  for (const name of backups.slice(retained)) {
    fs.rmSync(path.join(destination, name));
    removed.push(name);
  }

  return {
    file,
    size_bytes: fs.statSync(file).size,
    kept: Math.min(backups.length, retained),
    removed,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const dbArg = args.find((item) => !item.startsWith("--"));
  try {
    const result = backupSqlite({ dbPath: dbArg || undefined });
    console.log(
      JSON.stringify({
        ok: true,
        backup: result.file,
        size_bytes: result.size_bytes,
        kept: result.kept,
        removed: result.removed.length,
      }),
    );
  } catch (error) {
    console.error(`Backup failed: ${error.message}`);
    process.exit(1);
  }
}
