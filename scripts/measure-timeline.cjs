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
const breakdown = process.argv.includes("--latest-breakdown");

if (breakdown) {
  app.use((req, res, next) => {
    const enteredAt = performance.now();
    const json = res.json;
    res.json = function (body) {
      const jsonStartedAt = performance.now();
      const send = this.send;
      // Express passes the serialized JSON string to send().
      this.send = function (payload) {
        const now = performance.now();
        this.setHeader("Server-Timing", [
          `route;dur=${(jsonStartedAt - enteredAt).toFixed(2)}`,
          `json;dur=${(now - jsonStartedAt).toFixed(2)}`,
        ].join(", "));
        return send.call(this, payload);
      };
      return json.call(this, body);
    };
    next();
  });
}

app.use("/api/posts", (req, res, next) => {
  const allowed =
    (req.method === "GET" && ["/get_latest_post", "/get_following_post"].includes(req.path)) ||
    (req.method === "POST" && req.path === "/get_post_status");
  if (!allowed) {
    return res.sendStatus(404);
  }
  next();
}, require("express").json(), require("../routers/posts"));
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
  const startedAt = performance.now();
  const rows = await next({ model, action, ...params });
  if (action === "findMany") {
    const queries = durations.slice(start);
    groups.push({ model, queries: queries.length, dbMs: queries.reduce((total, time) => total + time, 0), rows: rows.length, prismaMs: Math.round(performance.now() - startedAt) });
  }
  return rows;
});

const conditions = ["get_latest_post", "get_following_post"].flatMap((endpoint) =>
  [10, 20].map((postLength) => ({ endpoint, postLength, samples: [] })),
);
const userId = 1;
const token = require("jsonwebtoken").sign({ id: userId }, process.env.SECRET_KEY, { expiresIn: "15m" });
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

async function measureOperation(endpoint, statusCalls) {
  durations.length = 0;
  groups.length = 0;
  const base = `http://127.0.0.1:${server.address().port}/api/posts`;
  const headers = { Authorization: `Bearer ${token}` };
  const start = performance.now();
  try {
    const list = await fetch(`${base}/${endpoint}?postLength=10`, {
      headers,
      signal: AbortSignal.timeout(20000),
    });
    const rows = await list.json();
    if (!list.ok || !Array.isArray(rows) || !rows.length) {
      throw new Error(`Invalid timeline response (HTTP ${list.status})`);
    }
    const body = JSON.stringify({ userId, postIds: rows.map(({ post }) => post.id) });
    const responses = await Promise.allSettled(
      Array.from({ length: statusCalls }, async () => {
        const status = await fetch(`${base}/get_post_status`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body,
          signal: AbortSignal.timeout(20000),
        });
        await status.arrayBuffer();
        if (!status.ok) throw new Error(`Status request returned HTTP ${status.status}`);
      }),
    );
    return {
      httpMs: performance.now() - start,
      errors: responses.filter(({ status }) => status === "rejected").length,
      queries: durations.length,
      dbMs: durations.reduce((sum, value) => sum + value, 0),
      posts: rows.length,
    };
  } catch {
    return { errors: 1 };
  }
}

function percentile(values, fraction) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.ceil(sorted.length * fraction) - 1]) : null;
}

async function compareOperations() {
  const trials = Number(process.env.TIMELINE_BENCHMARK_TRIALS ?? 30);
  if (!Number.isSafeInteger(trials) || trials < 1) throw new RangeError("Invalid trial count");
  for (const endpoint of ["get_latest_post", "get_following_post"]) {
    const variants = [{ statusCalls: 2, samples: [] }, { statusCalls: 1, samples: [] }];
    for (const variant of variants) await measureOperation(endpoint, variant.statusCalls);
    for (let trial = 0; trial < trials; trial++) {
      for (const variant of trial % 2 ? [...variants].reverse() : variants) {
        variant.samples.push(await measureOperation(endpoint, variant.statusCalls));
      }
    }
    for (const { statusCalls, samples } of variants) {
      const ok = samples.filter(({ errors }) => errors === 0);
      log(JSON.stringify({
        endpoint,
        userId,
        postLength: 10,
        statusCalls,
        trials,
        errors: samples.reduce((sum, sample) => sum + sample.errors, 0),
        failedOperations: trials - ok.length,
        p95Ms: percentile(ok.map(({ httpMs }) => httpMs), 0.95),
        dbQueryCounts: [...new Set(ok.map(({ queries }) => queries))].sort((a, b) => a - b),
        dbMedianMs: percentile(ok.map(({ dbMs }) => dbMs), 0.5),
        dbP95Ms: percentile(ok.map(({ dbMs }) => dbMs), 0.95),
        returnedCounts: [...new Set(ok.map(({ posts }) => posts))],
      }));
      if (ok.length !== trials) process.exitCode = 1;
    }
  }
}

async function measureLatestBreakdown() {
  const trials = Number(process.env.TIMELINE_BENCHMARK_TRIALS ?? 30);
  if (!Number.isSafeInteger(trials) || trials < 1) throw new RangeError("Invalid trial count");
  for (let trial = 0; trial <= trials; trial++) {
    durations.length = 0;
    groups.length = 0;
    const startedAt = performance.now();
    const url = `http://127.0.0.1:${server.address().port}/api/posts/get_latest_post?postLength=10`;
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20000),
    });
    const headersAt = performance.now();
    const body = await response.arrayBuffer();
    const finishedAt = performance.now();
    if (!response.ok) throw new Error(`HTTP ${response.status} get_latest_post`);
    log(JSON.stringify({
      trial,
      cold: trial === 0,
      totalMs: Math.round(finishedAt - startedAt),
      responseHeadersMs: Math.round(headersAt - startedAt),
      bodyReadMs: Math.round(finishedAt - headersAt),
      serverTiming: response.headers.get("server-timing"),
      queries: durations.length,
      dbMs: durations.reduce((sum, duration) => sum + duration, 0),
      groups: [...groups],
      bytes: body.byteLength,
    }));
  }
}

async function main() {
  try {
    const originalError = console.error;
    console.error = () => originalError("Timeline route reported an error");
    if (breakdown) {
      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      await measureLatestBreakdown();
      return;
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new Error("Benchmark user does not exist");
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    if (process.argv.includes("--compare-status")) {
      await compareOperations();
      return;
    }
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
