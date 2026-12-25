import { createNotesServer } from "./server.mjs";

const app = createNotesServer();
const { host, port } = await app.listen();
console.log(`[pi-web-notes] listening on http://${host}:${port} (vault: ${app.config.vaultRoot}, vditor: ${app.config.vditorVersion})`);

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
