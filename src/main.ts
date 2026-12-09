import { createMichelle } from "./server.js";

const m = createMichelle();
const { port, baseUrl } = await m.listen();
m.ctx.log(`Michelle started on ${m.ctx.config.host}:${port} (public URL ${baseUrl})`);

let stopping = false;
const stop = (sig: string) => {
  if (stopping) return;
  stopping = true;
  m.ctx.log(`Michelle received ${sig}, shutting down`);
  m.close().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
