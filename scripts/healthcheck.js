import { pathToFileURL } from "node:url";
import path from "node:path";

export async function runHealthcheck({
  url = process.env.HEALTHCHECK_URL ||
    `http://127.0.0.1:${Number(process.env.PORT) || 4326}/api/ready`,
  timeoutMs = 5000,
  fetchImpl = fetch,
} = {}) {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return {
    ok: response.ok && payload?.ok === true,
    http_status: response.status,
    status: payload?.status || (response.ok ? "unknown" : "unavailable"),
    service: payload?.service || "energy-ops-agent",
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    const result = await runHealthcheck();
    console.log(JSON.stringify(result));
    if (!result.ok) process.exit(1);
  } catch (error) {
    console.error(`Healthcheck failed: ${error?.name || "Error"}`);
    process.exit(1);
  }
}
