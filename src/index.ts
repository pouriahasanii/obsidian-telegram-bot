import { Bot, InlineKeyboard, Context } from "grammy";
import axios from "axios";
import * as cheerio from "cheerio";
import * as yaml from "js-yaml";
import * as dotenv from "dotenv";
import * as fs from "fs";
import * as path from "path";
import {
  LIFECYCLE_STATUSES,
  NoteStatus,
  applyArchiveToNote,
  createTargetFrontmatter,
  encodeGitHubPath,
  isHubOrSystemFile,
  parseNoteMarkdown,
} from "./frontmatter.js";

const envCandidates = [
  path.resolve(process.cwd(), ".env"),
  "/home/container/.env",
];

for (const envPath of envCandidates) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
    const raw = fs.readFileSync(envPath, "utf8").replace(/^\uFEFF/, "");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx > 0) {
        const key = trimmed.slice(0, eqIdx).trim();
        const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, "");
        if (!process.env[key]) process.env[key] = val;
      }
    }
    break;
  }
}

const BOT_TOKEN = process.env.BOT_TOKEN || "";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GITHUB_OWNER = process.env.GITHUB_OWNER || "pouriahasanii";
const GITHUB_REPO = process.env.GITHUB_REPO || "obsidian-pkm-vault";
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || "main";
const ALLOWED_USERS = (process.env.ALLOWED_USER_IDS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);

if (!BOT_TOKEN || !GITHUB_TOKEN || ALLOWED_USERS.length === 0) {
  console.error("Missing required startup env vars:", {
    cwd: process.cwd(),
    hasBotToken: Boolean(BOT_TOKEN),
    hasGithubToken: Boolean(GITHUB_TOKEN),
    allowedUserCount: ALLOWED_USERS.length,
  });
  process.exit(1);
}

const bot = new Bot(BOT_TOKEN);

const DEFAULT_FOLDERS = [
  "00_Inbox",
  "01_Learn",
  "02_AI",
  "03_Code",
  "04_Design",
  "05_Ebooks",
  "06_Tools",
  "07_Ideas",
  "99_Archive",
];

const FOLDER_ICONS: Record<string, string> = {
  "00_Inbox": "📥",
  "01_Learn": "📚",
  "02_AI": "🤖",
  "03_Code": "💻",
  "04_Design": "🎨",
  "05_Ebooks": "📖",
  "06_Tools": "🛠️",
  "07_Ideas": "💡",
  "99_Archive": "🗄️",
};

const ARCHIVE_SUBFOLDERS = [
  "01_Learn",
  "02_AI",
  "03_Code",
  "04_Design",
  "05_Ebooks",
  "06_Tools",
  "07_Ideas",
  "General",
];

const STATUS_LIST: readonly NoteStatus[] = LIFECYCLE_STATUSES;

interface DraftNote {
  text: string;
  userNote: string;
  caption?: string;
  author?: string;
  url?: string;
  imageUrl?: string;
  telegramPhotoFileId?: string;
  title: string;
  source: string;
  folder?: string;
  awaitingNewFolder?: boolean;
}

interface TrainItem {
  path: string;
  name: string;
  sha: string;
}

const drafts = new Map<number, DraftNote>();
const trainItems = new Map<string, TrainItem>();
let customFolders: string[] = [];
let lastTrainDate = "";

const githubApi = axios.create({
  baseURL: `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}`,
  headers: {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  },
});

function escapeHtml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|\n\r]+/g, "-").trim().slice(0, 50);
}

async function ensureFolderHubs(): Promise<void> {
  for (const folder of DEFAULT_FOLDERS) {
    const hubPath = `${folder}/${folder}.md`;
    const encodedHubPath = encodeGitHubPath(hubPath);
    try {
      await githubApi.get(`/contents/${encodedHubPath}?ref=${GITHUB_BRANCH}`);
    } catch (err: any) {
      if (err?.response?.status === 404) {
        const icon = FOLDER_ICONS[folder] || "📁";
        const content = `# ${icon} ${folder}\n\n![[Dashboard.base#${folder}]]\n`;
        try {
          await githubApi.put(`/contents/${encodedHubPath}`, {
            message: `📁 Create clickable folder hub for ${folder}`,
            content: Buffer.from(content, "utf8").toString("base64"),
            branch: GITHUB_BRANCH,
          });
        } catch {
          // Ignore race errors
        }
      }
    }
  }
}

async function getAvailableFolders(): Promise<string[]> {
  try {
    const res = await githubApi.get(`/contents?ref=${GITHUB_BRANCH}`);
    const repoDirs = Array.isArray(res.data)
      ? res.data
          .filter((item: any) => item.type === "dir" && !item.name.startsWith(".") && item.name !== "assets")
          .map((item: any) => item.name)
      : [];
    return Array.from(new Set([...DEFAULT_FOLDERS, ...customFolders, ...repoDirs])).sort();
  } catch {
    return Array.from(new Set([...DEFAULT_FOLDERS, ...customFolders])).sort();
  }
}

function detectSource(text: string): { source: string; url?: string } {
  const urlMatch = text.match(/https?:\/\/[^\s]+/i);
  const url = urlMatch ? urlMatch[0] : undefined;
  if (!url) return { source: "telegram" };
  const lower = url.toLowerCase();
  if (lower.includes("instagram.com")) return { source: "instagram", url };
  if (lower.includes("twitter.com") || lower.includes("x.com")) return { source: "twitter", url };
  if (lower.includes("youtube.com") || lower.includes("youtu.be")) return { source: "youtube", url };
  if (lower.includes("github.com")) return { source: "github", url };
  if (lower.includes("t.me")) return { source: "telegram", url };
  return { source: "web", url };
}

async function extractPostContent(
  text: string,
  url: string | undefined,
  source: string
): Promise<{ title: string; caption?: string; author?: string; imageUrl?: string; userNote: string }> {
  const userNote = text.replace(/https?:\/\/[^\s]+/g, "").trim();
  let title = userNote.length > 3 ? sanitizeFilename(userNote.split("\n")[0]) : "";
  let caption: string | undefined;
  let author: string | undefined;
  let imageUrl: string | undefined;

  if (url) {
    try {
      if (source === "twitter") {
        const match = url.match(/(?:twitter\.com|x\.com)\/([^/]+)\/status\/(\d+)/i);
        if (match) {
          const res = await axios.get(`https://api.fxtwitter.com/${match[1]}/status/${match[2]}`, {
            timeout: 6000,
          });
          const tweet = res.data?.tweet;
          if (tweet) {
            caption = tweet.text || undefined;
            author = tweet.author?.name ? `${tweet.author.name} (@${tweet.author.screen_name})` : `@${match[1]}`;
            imageUrl = tweet.media?.photos?.[0]?.url || tweet.media?.videos?.[0]?.thumbnail_url || undefined;
            if (!title && caption) title = sanitizeFilename(caption.split("\n")[0]);
          }
        }
      } else if (source === "youtube") {
        const res = await axios.get(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
          { timeout: 6000 }
        );
        if (res.data?.title) {
          if (!title) title = sanitizeFilename(res.data.title);
          caption = res.data.title;
          author = res.data.author_name || undefined;
          imageUrl = res.data.thumbnail_url || undefined;
        }
      } else {
        const res = await axios.get(url, {
          timeout: 6000,
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Accept-Language": "en-US,en;q=0.9,fa;q=0.8",
          },
        });
        const $ = cheerio.load(res.data);
        const ogTitle = $('meta[property="og:title"]').attr("content")?.trim() || $("title").first().text().trim();
        const ogDesc =
          $('meta[property="og:description"]').attr("content")?.trim() ||
          $('meta[name="description"]').attr("content")?.trim();
        const ogImage = $('meta[property="og:image"]').attr("content")?.trim();
        if (ogImage && ogImage.startsWith("http")) imageUrl = ogImage;

        if (ogDesc) {
          if (source === "instagram") {
            const quoted = ogDesc.match(/:\s*["“]([\s\S]+)["”]\s*\.?$/);
            caption = quoted ? quoted[1].trim() : ogDesc;
            const igAuthor = ogDesc.match(/-\s*([^-\n]+?)\s+on\s+/i);
            if (igAuthor) author = igAuthor[1].trim();
          } else {
            caption = ogDesc;
          }
        }
        if (!title && ogTitle) title = sanitizeFilename(ogTitle);
      }
    } catch {
      // Fallback gracefully when scraping is blocked
    }
  }

  if (!title) {
    title = `Note-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;
  }

  return { title, caption, author, imageUrl, userNote };
}

async function uploadImageToGitHub(draft: DraftNote, dateStr: string, shortId: string): Promise<string | undefined> {
  try {
    let imgBuffer: Buffer | undefined;
    let ext = "jpg";

    if (draft.telegramPhotoFileId) {
      const fileInfo = await bot.api.getFile(draft.telegramPhotoFileId);
      if (fileInfo.file_path) {
        const extMatch = fileInfo.file_path.match(/\.([a-zA-Z0-9]+)$/);
        if (extMatch) ext = extMatch[1].toLowerCase();
        const tgUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${fileInfo.file_path}`;
        const res = await axios.get(tgUrl, { responseType: "arraybuffer", timeout: 10000 });
        imgBuffer = Buffer.from(res.data);
      }
    } else if (draft.imageUrl) {
      const res = await axios.get(draft.imageUrl, {
        responseType: "arraybuffer",
        timeout: 8000,
        maxContentLength: 5 * 1024 * 1024,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
      });
      const ct = String(res.headers["content-type"] || "");
      if (ct.includes("png")) ext = "png";
      else if (ct.includes("webp")) ext = "webp";
      imgBuffer = Buffer.from(res.data);
    }

    if (!imgBuffer || imgBuffer.length === 0) return undefined;

    const assetPath = `assets/${dateStr}_${shortId}.${ext}`;
    await githubApi.put(`/contents/${encodeGitHubPath(assetPath)}`, {
      message: `🖼️ Save post image: ${assetPath}`,
      content: imgBuffer.toString("base64"),
      branch: GITHUB_BRANCH,
    });
    return assetPath;
  } catch {
    return undefined;
  }
}

async function buildFolderKeyboard(): Promise<InlineKeyboard> {
  const folders = await getAvailableFolders();
  const kb = new InlineKeyboard();
  folders.forEach((folder, idx) => {
    kb.text(`📁 ${folder}`, `folder:${folder}`);
    if (idx % 2 === 1) kb.row();
  });
  kb.row().text("➕ ساخت پوشه جدید", "folder:__NEW__");
  return kb;
}

function buildStatusKeyboard(): InlineKeyboard {
  const kb = new InlineKeyboard();
  STATUS_LIST.forEach((st, idx) => {
    kb.text(`🏷 ${st}`, `status:${st}`);
    if (idx % 2 === 1) kb.row();
  });
  return kb;
}

async function saveNoteToGitHub(draft: DraftNote, status: string): Promise<{ fileUrl: string; savedImage: boolean }> {
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const shortId = Math.random().toString(36).substring(2, 7);
  const folder = draft.folder || "00_Inbox";
  const category = folder.replace(/^\d+_/, "").toLowerCase();
  const sourceLabel = draft.source.charAt(0).toUpperCase() + draft.source.slice(1);
  const safeTitle = draft.title.replace(/\s+/g, "-").slice(0, 40) || "capture";
  const filePath = `${folder}/${dateStr}_${safeTitle}_${shortId}.md`;

  const assetPath = await uploadImageToGitHub(draft, dateStr, shortId);

  const frontmatter = createTargetFrontmatter({
    title: draft.title,
    category,
    status: (status as NoteStatus) || "inbox",
    source: draft.source,
    author: draft.author,
    url: draft.url,
    image: assetPath,
    hasText: Boolean(draft.userNote || draft.text),
    now,
  });

  const lines: string[] = [
    "---",
    yaml.dump(frontmatter, { lineWidth: -1 }).trim(),
    "---",
    "",
    `# ${draft.title}`,
    "",
    `🧭 **گراف و اتصالات:** [[${folder}]] · [[${sourceLabel}]] · [[Visual_Board.canvas|بورد تصویری]]`,
  ];

  if (draft.author) lines.push(`👤 **نویسنده / پیج:** ${draft.author}`);
  if (draft.url) lines.push(`🔗 **لینک منبع:** ${draft.url}`);
  lines.push("");

  if (assetPath) {
    lines.push(`![[${assetPath}]]`, "");
  }

  if (draft.caption) {
    lines.push("## 📝 کپشن پست", "", draft.caption, "");
    if (draft.userNote) {
      lines.push("## 💬 یادداشت شخصی", "", draft.userNote, "");
    }
  } else {
    lines.push("## 📝 محتوا", "", draft.userNote || draft.text || "(تصویر بدون متن)", "");
  }

  const base64Content = Buffer.from(lines.join("\n"), "utf8").toString("base64");

  const res = await githubApi.put(`/contents/${encodeGitHubPath(filePath)}`, {
    message: `📥 Capture [${category}/${status}]: ${draft.title}`,
    content: base64Content,
    branch: GITHUB_BRANCH,
  });

  const fileUrl =
    res.data?.content?.html_url ||
    `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/blob/${GITHUB_BRANCH}/${encodeGitHubPath(filePath)}`;
  return { fileUrl, savedImage: Boolean(assetPath) };
}

async function sendDailyTrain(chatId: number | string, isScheduled = false): Promise<void> {
  try {
    const res = await githubApi.get(`/contents/${encodeGitHubPath("00_Inbox")}?ref=${GITHUB_BRANCH}`);
    const files = Array.isArray(res.data)
      ? res.data.filter(
          (f: any) =>
            f.type === "file" &&
            f.name.endsWith(".md") &&
            !isHubOrSystemFile("00_Inbox", f.name)
        )
      : [];

    if (files.length === 0) {
      if (!isScheduled) {
        await bot.api.sendMessage(chatId, "🎉 پوشه <code>00_Inbox</code> شما خالی است! همه موارد مرور شده‌اند.", {
          parse_mode: "HTML",
        });
      }
      return;
    }

    const picked = files.sort(() => Math.random() - 0.5).slice(0, 3);
    await bot.api.sendMessage(
      chatId,
      `☀️ <b>برنامه مرور روزانه (Train)</b>\nامروز <b>${picked.length}</b> مورد از <code>00_Inbox</code> برای مرور انتخاب شد:`,
      { parse_mode: "HTML" }
    );

    for (const file of picked) {
      const fileRes = await githubApi.get(`/contents/${encodeGitHubPath(file.path)}?ref=${GITHUB_BRANCH}`);
      const rawContent = Buffer.from(fileRes.data.content, "base64").toString("utf8");
      const parsed = parseNoteMarkdown(rawContent);
      const displayTitle = parsed.title || file.name.replace(/\.md$/, "");
      const bodyWithoutFm = parsed.body.trim();
      const snippet = bodyWithoutFm.slice(0, 260).replace(/\n{3,}/g, "\n\n");

      const key = Math.random().toString(36).substring(2, 9);
      trainItems.set(key, { path: file.path, name: file.name, sha: fileRes.data.sha });

      const kb = new InlineKeyboard()
        .text("✅ مرور شد (انتقال به آرشیو)", `tr:arch:${key}`)
        .row()
        .text("⏭ فعلاً در Inbox بماند", `tr:skip:${key}`);

      const linkLine = parsed.url ? `\n🔗 <a href="${escapeHtml(parsed.url)}">باز کردن لینک منبع</a>` : "";
      await bot.api.sendMessage(
        chatId,
        `📌 <b>${escapeHtml(displayTitle)}</b>${linkLine}\n\n${escapeHtml(snippet)}${bodyWithoutFm.length > 260 ? "..." : ""}`,
        { parse_mode: "HTML", reply_markup: kb }
      );
    }
  } catch (err: any) {
    if (!isScheduled) {
      await bot.api.sendMessage(chatId, `❌ خطا در خواندن Inbox:\n${err.message}`);
    }
  }
}

async function archiveTrainItem(item: TrainItem, subfolder: string): Promise<string> {
  const encodedSrc = encodeGitHubPath(item.path);
  const fileRes = await githubApi.get(`/contents/${encodedSrc}?ref=${GITHUB_BRANCH}`);
  const rawContent = Buffer.from(fileRes.data.content, "base64").toString("utf8");
  const content = applyArchiveToNote(rawContent);
  const destPath = `99_Archive/${subfolder}/${item.name}`;

  const putRes = await githubApi.put(`/contents/${encodeGitHubPath(destPath)}`, {
    message: `🗄️ Archive reviewed note to 99_Archive/${subfolder}`,
    content: Buffer.from(content, "utf8").toString("base64"),
    branch: GITHUB_BRANCH,
  });

  await githubApi.delete(`/contents/${encodedSrc}`, {
    data: {
      message: `🧹 Remove archived note from 00_Inbox: ${item.name}`,
      sha: fileRes.data.sha,
      branch: GITHUB_BRANCH,
    },
  });

  return (
    putRes.data?.content?.html_url ||
    `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/blob/${GITHUB_BRANCH}/${encodeGitHubPath(destPath)}`
  );
}

function startDailyTrainScheduler() {
  setInterval(async () => {
    try {
      const now = new Date();
      const tehranTime = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Tehran",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(now);
      const tehranDate = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Tehran",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(now);

      if (tehranTime === "09:00" && lastTrainDate !== tehranDate) {
        lastTrainDate = tehranDate;
        for (const uid of ALLOWED_USERS) {
          await sendDailyTrain(uid, true);
        }
      }
    } catch (err) {
      console.error("Scheduler error:", err);
    }
  }, 30 * 1000);
}

bot.use(async (ctx, next) => {
  const userId = String(ctx.from?.id || "");
  if (!ALLOWED_USERS.includes(userId)) {
    await ctx.reply("⛔ شما مجاز به استفاده از این ربات نیستید.");
    return;
  }
  await next();
});

bot.command("start", async (ctx) => {
  await ctx.reply(
    "✅ ربات مدیریت دانش Obsidian آماده است!\n\n• هر لینک (اینستاگرام، توییتر/X، یوتیوب، وب)، متن یا عکسی را بفرستید تا همراه با عکس و کپشن در Obsidian ذخیره شود.\n• هر روز ساعت <b>۰۹:۰۰ صبح ایران</b> ۳ مورد از <code>00_Inbox</code> برای مرور ارسال می‌شود.\n• هر زمان خواستید دستی مرور کنید، دستور /train را بزنید.",
    { parse_mode: "HTML" }
  );
});

bot.command("train", async (ctx) => {
  if (ctx.chat?.id) {
    await sendDailyTrain(ctx.chat.id, false);
  }
});

bot.on(["message:text", "message:photo", "message:caption"], async (ctx: Context) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  const text = ctx.message?.text || ctx.message?.caption || "";
  if (text.startsWith("/")) return;

  const photos = ctx.message?.photo;
  const telegramPhotoFileId = photos && photos.length > 0 ? photos[photos.length - 1].file_id : undefined;

  const existingDraft = drafts.get(userId);
  if (existingDraft && existingDraft.awaitingNewFolder && !telegramPhotoFileId) {
    const cleanFolder = text.trim().replace(/[\\/:*?"<>|\s]+/g, "_");
    existingDraft.folder = cleanFolder;
    existingDraft.awaitingNewFolder = false;
    if (!customFolders.includes(cleanFolder)) customFolders.push(cleanFolder);
    await ctx.reply(
      `📁 <b>پوشه جدید انتخاب شد:</b> <code>${escapeHtml(cleanFolder)}</code>\n\nحالا <b>Status</b> یادداشت را انتخاب کنید:`,
      { parse_mode: "HTML", reply_markup: buildStatusKeyboard() }
    );
    return;
  }

  const { source, url } = detectSource(text);
  const { title, caption, author, imageUrl, userNote } = await extractPostContent(text, url, source);

  drafts.set(userId, {
    text,
    userNote,
    caption,
    author,
    url,
    imageUrl,
    telegramPhotoFileId,
    title,
    source,
  });

  const kb = await buildFolderKeyboard();
  const extraBadges: string[] = [];
  if (caption) extraBadges.push(`📝 کپشن (${caption.length} کاراکتر)`);
  if (telegramPhotoFileId || imageUrl) extraBadges.push("🖼️ تصویر آماده ذخیره");
  const badgeLine = extraBadges.length > 0 ? `\n${extraBadges.join(" · ")}` : "";

  await ctx.reply(
    `📌 <b>عنوان:</b> ${escapeHtml(title)}\n🌐 <b>منبع:</b> ${escapeHtml(source)}${badgeLine}\n\nلطفاً پوشه مقصد در Obsidian را انتخاب کنید:`,
    { parse_mode: "HTML", reply_markup: kb }
  );
});

bot.on("callback_query:data", async (ctx) => {
  const userId = ctx.from?.id;
  const data = ctx.callbackQuery.data;

  // Handle Train callbacks
  if (data.startsWith("tr:")) {
    const parts = data.split(":");
    const action = parts[1];
    const key = parts[2];
    const item = trainItems.get(key);

    if (!item) {
      await ctx.answerCallbackQuery({ text: "این کارت منقضی شده؛ دوباره /train بزنید." });
      return;
    }

    if (action === "skip") {
      trainItems.delete(key);
      await ctx.answerCallbackQuery({ text: "در Inbox باقی ماند" });
      await ctx.editMessageText("⏭ این مورد فعلاً در <code>00_Inbox</code> باقی ماند.", { parse_mode: "HTML" });
      return;
    }

    if (action === "arch") {
      await ctx.answerCallbackQuery();
      const kb = new InlineKeyboard();
      ARCHIVE_SUBFOLDERS.forEach((sub, idx) => {
        kb.text(`📂 ${sub}`, `tr:mv:${key}:${sub}`);
        if (idx % 2 === 1) kb.row();
      });
      await ctx.editMessageText(
        `🗄️ کدام زیرپوشه در <code>99_Archive</code> برای ذخیره <b>${escapeHtml(item.name)}</b> انتخاب شود؟`,
        { parse_mode: "HTML", reply_markup: kb }
      );
      return;
    }

    if (action === "mv") {
      const subfolder = parts[3] || "General";
      await ctx.answerCallbackQuery({ text: "در حال انتقال به آرشیو..." });
      try {
        const destUrl = await archiveTrainItem(item, subfolder);
        trainItems.delete(key);
        await ctx.editMessageText(
          `✅ <b>مرور و آرشیو شد!</b>\n\n🗄️ <b>مسیر جدید:</b> <code>99_Archive/${escapeHtml(subfolder)}</code>\n🔗 <a href="${escapeHtml(destUrl)}">مشاهده در گیت‌هاب</a>`,
          { parse_mode: "HTML" }
        );
      } catch (err: any) {
        await ctx.editMessageText(`❌ خطا در انتقال به آرشیو:\n${err.message}`);
      }
      return;
    }
  }

  // Handle Capture Draft callbacks
  const draft = drafts.get(userId);
  if (!draft) {
    await ctx.answerCallbackQuery({ text: "یادداشتی در جریان نیست. لطفاً پیام را مجدد بفرستید." });
    return;
  }

  if (data.startsWith("folder:")) {
    const folder = data.replace("folder:", "");
    if (folder === "__NEW__") {
      draft.awaitingNewFolder = true;
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(
        "✏️ نام پوشه جدید را تایپ و ارسال کنید (مثلاً <code>08_Marketing</code> یا <code>Security</code>):",
        { parse_mode: "HTML" }
      );
      return;
    }
    draft.folder = folder;
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      `📁 <b>پوشه انتخاب‌شده:</b> <code>${escapeHtml(folder)}</code>\n\nحالا <b>Status</b> این مطلب را انتخاب کنید:`,
      { parse_mode: "HTML", reply_markup: buildStatusKeyboard() }
    );
    return;
  }

  if (data.startsWith("status:")) {
    const status = data.replace("status:", "");
    await ctx.answerCallbackQuery({ text: "در حال ذخیره در GitHub..." });
    try {
      const { fileUrl, savedImage } = await saveNoteToGitHub(draft, status);
      drafts.delete(userId);
      const imgBadge = savedImage ? "\n🖼️ <b>تصویر:</b> در پوشه <code>assets/</code> ذخیره شد" : "";
      await ctx.editMessageText(
        `✅ <b>در Obsidian و GitHub ذخیره شد!</b>\n\n📁 <b>پوشه:</b> <code>${escapeHtml(draft.folder || "00_Inbox")}</code>\n🏷 <b>وضعیت:</b> <code>${escapeHtml(status)}</code>\n🌐 <b>منبع:</b> ${escapeHtml(draft.source)}${imgBadge}\n🔗 <a href="${escapeHtml(fileUrl)}">مشاهده فایل در گیت‌هاب</a>`,
        { parse_mode: "HTML" }
      );
    } catch (err: any) {
      await ctx.editMessageText(`❌ خطا در ذخیره فایل در گیت‌هاب:\n${err.message}`);
    }
  }
});

bot.catch((err) => {
  console.error("Bot error:", err.message || err);
});

ensureFolderHubs().catch((e) => console.error("Hub init error:", e));
startDailyTrainScheduler();
bot.start();
console.log("🚀 Obsidian Telegram Bot (GitHub API + Images + Daily Train 09:00 IRST) is running...");
