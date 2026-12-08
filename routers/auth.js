const router = require("express").Router();
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const generateIdenticon = require("../utils/generateIdenticon");

const prisma = require("../lib/prisma");
// 新規ユーザー登録
router.post("/register", async (req, res) => {
  const { username, accountId, email, password } = req.body;
  if (![username, accountId, email, password].every((value) =>
    typeof value === "string" && value.trim()
  )) {
    return res.status(401).json({
      error: "Invalid Value",
    });
  }

  if (!/^[a-zA-Z0-9_-]{3,32}$/.test(accountId)) {
    return res.status(400).json({ error: "Invalid account ID" });
  }

  // メールアドレスとパスワードのバリデーションチェック
  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!email.match(emailPattern)) {
    return res.status(401).json({
      error: "Invalid email address",
    });
  }
  const passwordPattern = /^[\w]{8,}$/;
  if (!password.match(passwordPattern)) {
    return res.status(401).json({
      error: "Invalid password",
    });
  }

  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const user = await prisma.user.create({
      data: {
        username,
        accountId: accountId.toLowerCase(),
        email,
        password: hashedPassword,
        profile: {
          create: {
            bio: "はじめまして",
            profileImageUrl: generateIdenticon(email),
          },
        },
      },
      select: {
        id: true,
        username: true,
        accountId: true,
        email: true,
        profile: true,
      },
    });
    return res.json({ user });
  } catch (error) {
    if (error.code === "P2002" && error.meta?.target?.includes("accountId")) {
      return res.status(409).json({ error: "Account ID already exists" });
    }
    if (error.code === "P2002" && error.meta?.target?.includes("email")) {
      return res.status(401).json({ error: "You are already registered" });
    }
    console.error("Registration failed", error.name, error.code ?? "");
    return res.status(500).json({ error: "Unable to register right now" });
  }
});

//ユーザーログインAPI
router.post("/login", async (req, res) => {
  const { email, identifier = email, password } = req.body;
  if (
    typeof identifier !== "string" ||
    !identifier.trim() ||
    typeof password !== "string" ||
    !password
  ) {
    return res.status(400).json({ error: "Invalid Value" });
  }

  const loginId = identifier.trim();
  const where = loginId.includes("@")
    ? { email: loginId }
    : { accountId: loginId.toLowerCase() };
  let user;
  try {
    user = await prisma.user.findUnique({ where });
  } catch (error) {
    console.error("Login user lookup failed", error.name, error.code ?? "");
    return res.status(500).json({ error: "Unable to log in right now" });
  }

  if (!user || !(await bcrypt.compare(password, user.password))) {
    return res
      .status(401)
      .json({ error: "your email address or password is not registered" });
  }

  const token = jwt.sign({ id: user.id }, process.env.SECRET_KEY, {
    expiresIn: "1d",
  });

  res.cookie("token", token, {
    httpOnly: false,
    secure: process.env.NODE_ENV === "production", // 本番環境ではtrue
    sameSite: "lax",
    maxAge: 60 * 60 * 24 * 7 * 1000, // 1週間
  });

  return res.json({ token });
});

module.exports = router;
