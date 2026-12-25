import path from "node:path";
import { pathToFileURL } from "node:url";
import { setLocalCredential } from "../server/auth.js";
import { appendAudit, openDatabase } from "../server/db.js";

const valueAfter = (args, flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};

export async function runSetLocalCredential({
  env = process.env,
  args = process.argv.slice(2),
} = {}) {
  const userId = String(valueAfter(args, "--user-id") || env.LOCAL_AUTH_USER_ID || "").trim();
  const username = String(valueAfter(args, "--username") || env.LOCAL_AUTH_USERNAME || "").trim();
  const password = String(env.LOCAL_AUTH_PASSWORD || "");
  const dbPath =
    valueAfter(args, "--db") ||
    env.ENERGY_DB_PATH ||
    path.resolve(process.cwd(), "data", "energy-ops.sqlite");
  if (!userId || !username || !password) {
    throw new Error(
      "缺少参数：请提供 --user-id <用户ID> --username <登录名>，并通过环境变量 LOCAL_AUTH_PASSWORD 传入密码（不要写在命令行参数里）。",
    );
  }
  const db = openDatabase(dbPath);
  try {
    const credential = await setLocalCredential(db, { userId, username, password });
    appendAudit(db, {
      actor_id: "system",
      actor_name: "本地凭据管理脚本",
      actor_role: "system",
      action: "auth.credential.set",
      outcome: "allowed",
      target_type: "user",
      target_id: userId,
      result_summary: `已为账号 ${credential.username} 设置或轮换本地登录密码。`,
      metadata: { username: credential.username },
    });
    return { ok: true, user_id: credential.user_id, username: credential.username, db: path.resolve(dbPath) };
  } finally {
    db.close();
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    const result = await runSetLocalCredential();
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(`Set local credential failed: ${error.message}`);
    process.exitCode = 1;
  }
}
