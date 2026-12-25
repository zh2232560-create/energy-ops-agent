import path from "node:path";
import { pathToFileURL } from "node:url";
import { createMockUpstream } from "./mock-upstream-app.js";

export async function startMockUpstream({
  port = 0,
  host = "127.0.0.1",
  tokens,
  now,
  logger,
  statePath = null,
} = {}) {
  const mock = createMockUpstream({ tokens, now, logger, statePath });
  const server = await new Promise((resolve, reject) => {
    const listening = mock.app.listen(port, host, () => resolve(listening));
    listening.on("error", reject);
  });
  const address = server.address();
  const root = `http://${host}:${address.port}`;
  return {
    ...mock,
    server,
    root,
    urls: {
      assets: `${root}/api/v1/assets`,
      scada: `${root}/api/v1/scada`,
      algorithms: `${root}/api/v1/algorithms`,
      workorders: `${root}/api/v1/workorders`,
    },
    close: async () => {
      mock.flush();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const port = Number(process.env.UPSTREAM_PORT) || 4327;
  const host = process.env.HOST || "127.0.0.1";
  const simulate = process.env.UPSTREAM_SIMULATE !== "false";
  const statePath = process.env.UPSTREAM_STATE_PATH || null;
  const instance = await startMockUpstream({
    port,
    host,
    logger: (line) => console.log(`[mock-upstream] ${line}`),
    statePath,
  });
  let timer = null;
  if (simulate) {
    timer = setInterval(() => instance.tick(), 8_000);
    timer.unref?.();
  }
  console.log(`Mock upstream API listening on ${instance.root}`);
  if (statePath) console.log(`Mock upstream state file: ${statePath}`);
  console.log("This service is a local API simulator, not a production energy system.");

  const shutdown = () => {
    if (timer) clearInterval(timer);
    instance.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
