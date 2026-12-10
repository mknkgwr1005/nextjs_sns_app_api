// lib/prisma.js
const { PrismaClient } = require("@prisma/client");

let prisma;

if (process.env.NODE_ENV === "production") {
  prisma = new PrismaClient();
} else {
  if (!global.prisma) {
    global.prisma = new PrismaClient({
      log: ["error", { emit: "event", level: "query" }],
    });

    global.prisma.$on("query", ({ duration }) => {
      console.log(
        JSON.stringify({
          event: "prisma.query",
          durationMs: duration,
        }),
      );
    });
  }
  prisma = global.prisma;
}

module.exports = prisma;
