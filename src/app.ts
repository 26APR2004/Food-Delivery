import { readFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { registerOrders } from "./orders";

export function buildApp() {
  const app = Fastify({ logger: true });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof Error && "validation" in error) {
      return reply.code(400).send({ error: { code: "VALIDATION_ERROR", message: error.message } });
    }
    app.log.error(error);
    return reply.code(500).send({ error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred." } });
  });
  app.get("/", async () => ({ message: "Tomato Live API is running!" }));
  const shopPage = readFileSync(join(__dirname, "..", "public", "index.html"), "utf8");
  app.get("/shop", async (_request, reply) => reply.type("text/html; charset=utf-8").send(shopPage));
  registerOrders(app);
  return app;
}

