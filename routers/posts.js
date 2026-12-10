const { randomUUID } = require("node:crypto");
const router = require("express").Router();
const isAuthenticated = require("../middlewares/isAuthenticated");

const prisma = require("../lib/prisma");

const SUPABASE_URL =
  process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SUPABASE_STORAGE_BUCKET =
  process.env.SUPABASE_STORAGE_BUCKET || "post-images";

// ポスト投稿
router.post("/post", isAuthenticated, async (req, res) => {
  const { content, mediaUrl } = req.body;

  if (!content && !mediaUrl) {
    return res.status(400).json({ message: "投稿内容がありません" });
  }

  try {
    const newPost = await prisma.post.create({
      data: {
        content,
        mediaUrl,
        authorId: req.userId,
      },
      include: {
        author: {
          include: {
            profile: true,
          },
        },
      },
    });

    const formattedPost = {
      type: "post",
      createdAt: newPost.createdAt,
      post: newPost,
    };

    return res.status(201).json(formattedPost);
  } catch (error) {
    console.log(error);
    res.status(500).json({ message: "サーバーエラーです" });
  }
});

// 画像アップロード用の署名URLを発行
router.post("/upload_signed_url", isAuthenticated, async (req, res) => {
  const { fileName, contentType } = req.body;

  if (!fileName || !contentType) {
    return res
      .status(400)
      .json({ message: "fileName と contentType は必須です" });
  }

  if (!contentType.startsWith("image/")) {
    return res
      .status(400)
      .json({ message: "画像ファイルのみアップロード可能です" });
  }

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({
      message:
        "サーバー環境変数が不足しています（SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY）",
    });
  }

  try {
    const extension = fileName.includes(".")
      ? fileName.split(".").pop().toLowerCase()
      : "jpg";
    const safeExtension = /^[a-z0-9]+$/.test(extension) ? extension : "jpg";
    const objectPath = `${req.userId}/${Date.now()}-${crypto.randomUUID()}.${safeExtension}`;

    const response = await fetch(
      `${SUPABASE_URL}/storage/v1/object/upload/sign/${SUPABASE_STORAGE_BUCKET}/${objectPath}`,
      {
        method: "POST",
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ upsert: false }),
      },
    );

    if (!response.ok) {
      const errorText = await response.text();
      return res.status(500).json({
        message: "署名URLの発行に失敗しました",
        detail: errorText,
      });
    }

    const data = await response.json();
    const signedUrl = `${SUPABASE_URL}/storage/v1${data.url}`;
    const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_STORAGE_BUCKET}/${objectPath}`;

    return res.status(200).json({
      signedUrl,
      publicUrl,
      path: objectPath,
    });
  } catch (error) {
    console.error("署名URL発行エラー:", error);
    return res.status(500).json({ message: "サーバーエラーです" });
  }
});

// リプライ投稿
router.post("/reply/:parentId", isAuthenticated, async (req, res) => {
  const { content } = req.body;
  const parentId = parseInt(req.params.parentId);

  if (!content) {
    return res.status(400).json({ message: "投稿内容がありません" });
  }

  try {
    const newPost = await prisma.$transaction(async (tx) => {
      const parent = await tx.post.findUniqueOrThrow({
        where: { id: parentId },
        select: { authorId: true },
      });
      const reply = await tx.post.create({
        data: {
          content,
          authorId: req.userId,
          parentId: parentId,
        },
        include: {
          author: {
            include: {
              profile: true,
            },
          },
        },
      });

      if (parent.authorId !== req.userId) {
        await tx.notification.create({
          data: {
            type: "REPLY",
            recipientId: parent.authorId,
            actorId: req.userId,
            postId: parentId,
            replyPostId: reply.id,
          },
        });
      }

      return reply;
    });

    const formattedPost = {
      type: "post",
      createdAt: newPost.createdAt,
      post: newPost,
    };

    return res.status(201).json(formattedPost);
  } catch (error) {
    console.log(error);
    res.status(500).json({ message: "サーバーエラーです" });
  }
});

// 親ポスト取得
router.get("/get_parent_post/:parentId", isAuthenticated, async (req, res) => {
  const parentId = parseInt(req.params.parentId);

  try {
    const parentPost = await prisma.post.findUnique({
      where: { id: parentId },
      select: {
        id: true,
        content: true,
        createdAt: true,
        authorId: true,
        mediaUrl: true,
        author: {
          select: {
            id: true,
            username: true,
            accountId: true,
            profile: {
              select: {
                profileImageUrl: true,
              },
            },
          },
        },
      },
    });
    return res.status(201).json(parentPost);
  } catch (error) {
    console.error(error);
  }
});

//最新のポスト取得
router.get("/get_latest_post", isAuthenticated, async (req, res) => {
  const postLength = Number.parseInt(req.query.postLength, 10) || 10;
  const searchWord = req.query.searchWord;
  if (searchWord !== undefined && typeof searchWord !== "string") {
    return res.status(400).json({ message: "検索ワードが無効です" });
  }
  const searchText = searchWord?.replace(/　/g, " ").trim();
  const contentFilter = searchText?.replace(/[\\%_]/g, "\\$&");
  const requestId = randomUUID();
  const authorSelect = {
    username: true,
    accountId: true,
    profile: { select: { profileImageUrl: true } },
  };

  try {
    console.log("[get_latest_post] 通常投稿の取得開始", {
      requestId,
      postLength,
    });
    const postsStartedAt = performance.now();
    const latestPosts = await prisma.post.findMany({
      where: {
        parentId: null,
        ...(contentFilter ? { content: { contains: contentFilter } } : {}),
      },
      take: postLength,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: {
        likes: true,
        replies: {
          include: {
            likes: true,
            author: { select: authorSelect },
          },
        },
        author: { select: authorSelect },
        _count: { select: { replies: true, likes: true, reposts: true } },
      },
    });
    console.log("[get_latest_post] 通常投稿の取得", {
      requestId,
      durationMs: Number((performance.now() - postsStartedAt).toFixed(2)),
      rows: latestPosts.length,
    });

    const formattedPosts = latestPosts.map((p) => ({
      type: "post",
      createdAt: p.createdAt,
      post: p,
    }));

    if (searchText) return res.json(formattedPosts);

    console.log("[get_latest_post] リポストの取得開始", {
      requestId,
      postLength,
    });
    const repostsStartedAt = performance.now();

    const reposts = await prisma.repost.findMany({
      take: postLength,
      orderBy: { createdAt: "desc" },
      include: {
        user: { select: { username: true } },
        post: {
          include: {
            author: { select: authorSelect },
            likes: true,
            replies: {
              include: {
                likes: true,
                author: { select: authorSelect },
              },
            },
          },
        },
      },
    });

    console.log("[get_latest_post] リポストの取得", {
      requestId,
      durationMs: Number((performance.now() - repostsStartedAt).toFixed(2)),
      rows: reposts.length,
    });

    const formattedReposts = reposts.map((r) => ({
      type: "repost",
      createdAt: r.createdAt,
      post: r.post,
      repostedBy: r.user,
    }));

    const timeline = [...formattedPosts, ...formattedReposts].sort(
      (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
    );

    return res.json(timeline);
  } catch (error) {
    console.error("[get_latest_post] 取得失敗", { requestId, error });
    res.status(500).json({ message: "サーバーエラーです" });
  }
});

// フォロー中のユーザーのポストのみ取得
router.get("/get_following_post", isAuthenticated, async (req, res) => {
  const postLength = Number.parseInt(req.query.postLength, 10) || 10;
  const userId = req.userId;

  try {
    const followingList = await prisma.follow.findMany({
      where: { followerId: userId },
      select: { followingId: true },
    });

    let ids = followingList.map((f) => f.followingId);
    ids.push(userId);

    // 1回のクエリでまとめて取得
    const latestPosts = await prisma.post.findMany({
      take: postLength,
      orderBy: { createdAt: "desc" },
      where: {
        parentId: null,
        authorId: { in: ids },
      },
      include: {
        likes: true,
        replies: true,
        author: {
          include: {
            profile: true,
          },
        },
        replies: {
          include: {
            likes: true,
            author: {
              include: {
                profile: true,
              },
            },
          },
        },
      },
    });

    const reposts = await prisma.repost.findMany({
      take: postLength,
      orderBy: { createdAt: "desc" },
      where: {
        userId: { in: ids },
      },
      include: {
        user: { include: { profile: true } }, // ← リポストした人
        post: {
          include: {
            author: { include: { profile: true } },
            likes: true,
            replies: {
              include: {
                likes: true,
                author: {
                  include: {
                    profile: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    const formattedPosts = latestPosts.map((p) => ({
      type: "post",
      createdAt: p.createdAt,
      post: p,
    }));

    const formattedReposts = reposts.map((r) => ({
      type: "repost",
      createdAt: r.createdAt,
      post: r.post,
      repostedBy: r.user,
    }));

    const timeline = [...formattedPosts, ...formattedReposts].sort(
      (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
    );

    return res.json(timeline);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "サーバーエラーです" });
  }
});

// ユーザーのポストを取得
router.get("/:userId", async (req, res) => {
  const { userId } = req.params;

  try {
    const userPosts = await prisma.post.findMany({
      where: { authorId: parseInt(userId) },
      orderBy: { createdAt: "desc" },
      take: 10,
      include: { author: true },
    });

    return res.status(200).json(userPosts);
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "サーバーエラーです" });
  }
});

// ログインユーザーの投稿に届いた返信を取得
router.get("/reply/:userId", isAuthenticated, async (req, res) => {
  if (req.params.userId !== String(req.userId)) {
    return res
      .status(403)
      .json({ message: "この一覧を取得する権限がありません。" });
  }

  try {
    const userReplyPosts = await prisma.post.findMany({
      where: { parent: { authorId: req.userId } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 10,
      select: {
        id: true,
        content: true,
        createdAt: true,
        authorId: true,
        author: {
          select: {
            username: true,
            accountId: true,
            profile: { select: { profileImageUrl: true } },
          },
        },
        parent: { select: { content: true, mediaUrl: true } },
      },
    });

    return res.status(200).json(userReplyPosts);
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "サーバーエラーです" });
  }
});

// ユーザーのポストにいいねをする
router.post("/add_like", isAuthenticated, async (req, res) => {
  const { postId } = req.body;
  const userId = req.userId;

  try {
    const newLike = await prisma.$transaction(async (tx) => {
      const existingLike = await tx.like.findUnique({
        where: { userId_postId: { userId, postId } },
      });

      if (existingLike) {
        await tx.notification.deleteMany({
          where: { likeId: existingLike.id },
        });
        await tx.like.delete({ where: { id: existingLike.id } });
        return null;
      }

      const like = await tx.like.create({
        data: { postId, userId },
        include: { post: { select: { authorId: true } } },
      });
      const { post, ...newLike } = like;

      if (post.authorId !== userId) {
        await tx.notification.create({
          data: {
            type: "LIKE",
            recipientId: post.authorId,
            actorId: userId,
            postId,
            likeId: newLike.id,
          },
        });
      }

      return newLike;
    });

    if (!newLike) {
      return res
        .status(200)
        .json({ message: "いいね解除しました", isLiked: false });
    }

    return res.status(201).json({ newLike, isLiked: true });
  } catch (error) {
    console.log(error);
    res.status(500).json({ message: "サーバーエラーです" });
  }
});

// ユーザーのポストをリポストをする
router.post("/add_repost", isAuthenticated, async (req, res) => {
  const { postId } = req.body;
  const userId = req.userId;

  try {
    const repostWithUser = await prisma.$transaction(async (tx) => {
      const existing = await tx.repost.findUnique({
        where: { userId_postId: { userId, postId } },
      });

      if (existing) {
        await tx.notification.deleteMany({ where: { repostId: existing.id } });
        await tx.repost.delete({ where: { id: existing.id } });
        return null;
      }

      const repost = await tx.repost.create({
        data: { userId, postId },
        include: {
          user: { include: { profile: true } },
          post: {
            include: {
              author: { include: { profile: true } },
              likes: true,
              replies: {
                include: {
                  likes: true,
                  author: { include: { profile: true } },
                },
              },
            },
          },
        },
      });

      if (repost.post.authorId !== userId) {
        await tx.notification.create({
          data: {
            type: "REPOST",
            recipientId: repost.post.authorId,
            actorId: userId,
            postId,
            repostId: repost.id,
          },
        });
      }

      return repost;
    });

    if (!repostWithUser) {
      return res
        .status(409)
        .json({ message: "リポストを解除しました", isReposted: false });
    }

    return res.status(201).json({
      type: "repost",
      createdAt: repostWithUser.createdAt,
      post: repostWithUser.post,
      repostedBy: repostWithUser.user,
      isReposted: true,
    });
  } catch (error) {
    console.log(error);
    res.status(500).json({ message: "サーバーエラーです" });
  }
});

// ポストのステータスを表示
router.post("/get_post_status", async (req, res) => {
  const { postIds, userId } = req.body;

  // 1. いいね情報をまとめて取得
  const existingLikes = await prisma.like.findMany({
    where: {
      userId: Number(userId),
      postId: { in: postIds.map(Number) },
    },
  });

  // 2. リポスト情報をまとめて取得
  const existingReposts = await prisma.repost.findMany({
    where: {
      userId: Number(userId),
      postId: { in: postIds.map(Number) },
    },
  });

  // 3. 各ポストのステータスをまとめて取得
  const statuses = await prisma.post.findMany({
    where: {
      id: { in: postIds.map(Number) },
    },
    include: {
      replies: true,
      likes: true,
      reposts: true,
    },
  });

  return res.status(200).json({
    likes: existingLikes,
    reposts: existingReposts,
    statuses: statuses,
  });
});

router.delete("/delete_post", isAuthenticated, async (req, res) => {
  const { postId, content } = req.query;
  const id = parseInt(postId);

  try {
    const targetPost = await prisma.$transaction(async (tx) => {
      await tx.notification.deleteMany({
        where: { OR: [{ postId: id }, { replyPostId: id }] },
      });
      return tx.post.delete({
        where: { id, authorId: req.userId, content },
      });
    });

    return res.status(201).json(targetPost);
  } catch (error) {
    console.error(error);
    return res.status(401).json("ポストを削除できませんでした");
  }
});

router.post("/get_notification", isAuthenticated, async (req, res) => {
  try {
    const notifications = await prisma.notification.findMany({
      where: {
        recipientId: req.userId,
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: {
        actor: { select: { username: true } },
        post: { select: { content: true } },
      },
    });
    return res.status(200).json(notifications);
  } catch (error) {
    console.error("通知の取得に失敗しました", error);
    return res.status(500).json("情報を取得できませんでした");
  }
});

module.exports = router;
