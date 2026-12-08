import { createServer } from "node:http";
import { createSyncListener } from "./server.js";

const port = Number(process.env.PORT ?? 8080);
const dataDir = process.env.DATA_DIR ?? "/data";

if (!Number.isFinite(port) || port <= 0) {
  throw new Error(`Invalid PORT: ${process.env.PORT ?? ""}`);
}

const server = createServer(createSyncListener(dataDir));
server.listen(port, "0.0.0.0", () => {
  console.log(`[sync-server] listening on ${port}, data=${dataDir}`);
});
