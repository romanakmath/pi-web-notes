import { basename } from "node:path";
import { createNotesServer } from "./server.mjs";

const app = createNotesServer();
const { host, port } = await app.listen();
const extras = app.config.extraVaults
  .map((v) => (v.id === basename(v.root) ? v.root : `${v.id}=${v.root}`))
  .join(", ");
console.log(`[pi-web-notes] listening on http://${host}:${port} (vault: ${app.config.vaultRoot}, vditor: ${app.config.vditorVersion})${extras ? ` (+extra vaults: ${extras})` : ""}`);

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
