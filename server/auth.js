import crypto from "node:crypto";
import { promisify } from "node:util";
import { parseUser } from "./db.js";

const scrypt = promisify(crypto.scrypt);

const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{2,63}$/;
const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 256;

const nowIso = () => new Date().toISOString();
const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(String(password), salt, SCRYPT_KEY_LENGTH, SCRYPT_OPTIONS);
  return [
    "scrypt",
    SCRYPT_OPTIONS.N,
    SCRYPT_OPTIONS.r,
    SCRYPT_OPTIONS.p,
    salt.toString("base64url"),
    Buffer.from(derived).toString("base64url"),
  ].join("$");
}

export async function verifyPassword(password, encoded) {
  const parts = String(encoded || "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltText, hashText] = parts;
  const expected = Buffer.from(hashText, "base64url");
  if (expected.length !== SCRYPT_KEY_LENGTH) return false;
  try {
    const derived = await scrypt(
      String(password),
      Buffer.from(saltText, "base64url"),
      SCRYPT_KEY_LENGTH,
      { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT_OPTIONS.maxmem },
    );
    return crypto.timingSafeEqual(Buffer.from(derived), expected);
  } catch {
    return false;
  }
}

export function normalizeUsername(value) {
  return String(value || "").trim().toLowerCase();
}

export async function setLocalCredential(
  db,
  { userId, username, password, mustChangePassword = false },
) {
  const normalized = normalizeUsername(username);
  if (!USERNAME_PATTERN.test(normalized)) {
    const error = new Error("用户名需为 3-64 位小写字母、数字、点、下划线或连字符。");
    error.code = "INVALID_USERNAME";
    throw error;
  }
  const plain = String(password || "");
  if (plain.length < MIN_PASSWORD_LENGTH) {
    const error = new Error(`密码至少需要 ${MIN_PASSWORD_LENGTH} 个字符。`);
    error.code = "WEAK_PASSWORD";
    throw error;
  }
  if (plain.length > MAX_PASSWORD_LENGTH) {
    const error = new Error(`密码不能超过 ${MAX_PASSWORD_LENGTH} 个字符。`);
    error.code = "PASSWORD_TOO_LONG";
    throw error;
  }
  const user = db.prepare("SELECT id FROM users WHERE id = ?").get(userId);
  if (!user) {
    const error = new Error(`未知用户 ${userId}。`);
    error.code = "UNKNOWN_USER";
    throw error;
  }
  const owner = db
    .prepare("SELECT user_id FROM local_credentials WHERE username = ?")
    .get(normalized);
  if (owner && owner.user_id !== userId) {
    const error = new Error("该用户名已被其他账号使用。");
    error.code = "USERNAME_TAKEN";
    throw error;
  }
  const passwordHash = await hashPassword(plain);
  db.prepare(
    `INSERT INTO local_credentials (user_id, username, password_hash, must_change_password, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       username = excluded.username,
       password_hash = excluded.password_hash,
       must_change_password = excluded.must_change_password,
       updated_at = excluded.updated_at`,
  ).run(userId, normalized, passwordHash, mustChangePassword ? 1 : 0, nowIso());
  return { user_id: userId, username: normalized };
}

export function findCredentialByUsername(db, username) {
  return db
    .prepare(
      `SELECT c.user_id, c.username, c.password_hash, c.must_change_password, u.*
       FROM local_credentials c JOIN users u ON u.id = c.user_id
       WHERE c.username = ?`,
    )
    .get(normalizeUsername(username));
}

export async function verifyLocalLogin(db, username, password) {
  const credential = findCredentialByUsername(db, username);
  const plain = String(password || "");
  if (!credential) {
    // Keep timing close to a real verification so username enumeration is harder.
    await scrypt(plain, "energy-ops-auth-dummy-salt", SCRYPT_KEY_LENGTH, SCRYPT_OPTIONS).catch(
      () => null,
    );
    return null;
  }
  if (plain.length > MAX_PASSWORD_LENGTH) return null;
  const valid = await verifyPassword(plain, credential.password_hash);
  if (!valid) return null;
  return {
    user: parseUser(credential),
    credential,
  };
}

export function purgeExpiredSessions(db, now = Date.now()) {
  const result = db
    .prepare("DELETE FROM auth_sessions WHERE expires_at <= ?")
    .run(new Date(now).toISOString());
  return Number(result.changes) || 0;
}

export function createSession(
  db,
  userId,
  { ttlMs = 12 * 60 * 60 * 1000, ip = null, userAgent = null, authMethod = "cookie" } = {},
) {
  purgeExpiredSessions(db);
  const token = crypto.randomBytes(32).toString("base64url");
  const csrfToken = crypto.randomBytes(24).toString("base64url");
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  db.prepare(
    `INSERT INTO auth_sessions
      (id, user_id, created_at, expires_at, last_seen_at, csrf_token, auth_method, user_agent, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sha256(token),
    userId,
    createdAt,
    expiresAt,
    createdAt,
    csrfToken,
    authMethod,
    userAgent ? String(userAgent).slice(0, 300) : null,
    ip ? String(ip).slice(0, 64) : null,
  );
  return { token, csrfToken, expiresAt };
}

export function findSession(db, token) {
  if (!token || typeof token !== "string") return null;
  const sessionId = sha256(token);
  const row = db
    .prepare(
      `SELECT s.id AS session_id, s.csrf_token, s.expires_at, s.auth_method,
              u.id, u.name, u.role, u.title, u.can_approve, u.permissions_json
       FROM auth_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = ?`,
    )
    .get(sessionId);
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare("DELETE FROM auth_sessions WHERE id = ?").run(sessionId);
    return null;
  }
  db.prepare("UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?").run(
    nowIso(),
    sessionId,
  );
  return {
    sessionId,
    csrfToken: row.csrf_token,
    expiresAt: row.expires_at,
    authMethod: row.auth_method,
    user: parseUser(row),
  };
}

export function revokeSession(db, token) {
  if (!token) return false;
  const result = db.prepare("DELETE FROM auth_sessions WHERE id = ?").run(sha256(token));
  return (Number(result.changes) || 0) > 0;
}

export function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    const raw = part.slice(index + 1).trim();
    try {
      cookies[key] = decodeURIComponent(raw);
    } catch {
      cookies[key] = raw;
    }
  }
  return cookies;
}

export function sessionCookie(token, { maxAgeSeconds, secure, name = "energy_ops_session" }) {
  const parts = [
    `${name}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie({ secure, name = "energy_ops_session" }) {
  const parts = [`${name}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function secureCookieForRequest(req, authConfig) {
  if (authConfig?.cookieSecure === true) return true;
  if (authConfig?.cookieSecure === false) return false;
  const forwarded = String(req.get("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
  return forwarded === "https" || Boolean(req.secure);
}

export function constantTimeEquals(left, right) {
  const a = Buffer.from(String(left ?? ""));
  const b = Buffer.from(String(right ?? ""));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function authorizationBearer(req) {
  const header = String(req.get("authorization") || "").trim();
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : "";
}

