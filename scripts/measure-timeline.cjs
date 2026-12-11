const { once } = require("node:events");
const { randomBytes } = require("node:crypto");
const { join } = require("node:path");

require("dotenv").config({ path: join(__dirname, "..", ".env") });
process.env.NODE_ENV = "development";
process.env.SECRET_KEY = randomBytes(32).toString("hex");
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
global.prisma = prisma;
const app = require("express")();
app.use("/api/posts", (req, res, next) => {
  if (req.method !== "GET" || !["/get_latest_post", "/get_following_post"].includes(req.path)) {
    return res.sendStatus(404);
  }
  next();
}, require("../routers/posts"));
// Keep the benchmark output limited to measurements and field names.
const log = console.log;
console.log = (...args) => {
  if (!String(args[0]).startsWith("[get_latest_post]")) log(...args);
};

const durations = [];
const groups = [];
prisma.$on("query", ({ duration }) => durations.push(duration));
prisma.$use(async ({ model, action, ...params }, next) => {
  // Requests run serially, so emitted queries belong to the current Prisma call.
  const start = durations.length;
  const rows = await next({ model, action, ...params });
  if (action === "findMany") {
    const queries = durations.slice(start);
    groups.push({ model, queries: queries.length, dbMs: queries.reduce((total, time) => total + time, 0), rows: rows.length });
  }
  return rows;
});

const conditions = ["get_latest_post", "get_following_post"].flatMap((endpoint) =>
  [10, 20].map((postLength) => ({ endpoint, postLength, samples: [] })),
);
const userId = 1;
const token = require("jsonwebtoken").sign({ id: userId }, process.env.SECRET_KEY, { expiresIn: "5m" });
let server;
async function run(condition, record) {
  durations.length = 0;
  groups.length = 0;
  const { endpoint, postLength } = condition;
  const start = performance.now();
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/posts/${endpoint}?postLength=${postLength}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20000),
  });
  const buffer = await res.arrayBuffer();
  const httpMs = Math.round(performance.now() - start);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${endpoint} ${postLength}`);
  if (!record) return;
  const rows = JSON.parse(Buffer.from(buffer).toString("utf8"));
  const authors = rows.flatMap(({ post }) => [post.author, ...(post.replies ?? []).map((reply) => reply.author)]);
  const repostUsers = rows.filter(({ type }) => type === "repost").map(({ repostedBy }) => repostedBy);
  const keys = (objects) => Array.from(new Set(objects.filter(Boolean).flatMap(Object.keys))).sort();
  condition.samples.push({
    httpMs, bytes: buffer.byteLength, groups: [...groups],
    totalQueries: durations.length,
    authorKeys: keys(authors),
    authorProfileKeys: keys(authors.map((author) => author?.profile)),
    repostUserKeys: keys(repostUsers),
  });
}

async function main() {
  try {
    const originalError = console.error;
    console.error = () => originalError("Timeline route reported an error");
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new Error("Benchmark user does not exist");
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    for (const condition of conditions) await run(condition, false);
    for (let trial = 0; trial < 5; trial++) {
      for (const condition of trial % 2 ? [...conditions].reverse() : conditions) await run(condition, true);
    }
    for (const condition of conditions) log(JSON.stringify(condition));
  } catch (error) {
    process.stderr.write(`Benchmark failed: ${error.code ?? ""} ${error.message.startsWith("HTTP ") ? error.message : error.name}\n`);
    process.exitCode = 1;
  } finally {
    server?.close();
    await prisma.$disconnect();
  }
}
void main();
