# Baseline — obsidian-telegram-bot (M0)

تهیه‌شده: 2026-11-26

## مبنای سورس و محیط اجرا (SillyDev)
- **مخزن GitHub:** `pouriahasanii/obsidian-telegram-bot` (شاخه `main`)
- **Commit مبنا (M0):** `4eece9debe49e4a44df3a7fe8bebbe6f0f320043`
- **تنظیمات SillyDev (`sillydev.conf`):** `image = "Nodejs 25"`
- **Startup پیش از M1:** `MAIN_FILE = "src/index.ts"` (`ts-node --esm /home/container/src/index.ts`)
- **اصلاح M1 برای اجرای چندفایله:** `"type": "module"` + `module: "NodeNext"` + `"postinstall": "npm run build"` + `MAIN_FILE = "dist/index.js"` (چون `ts-node --esm` روی Node 25/26 با `child-loader.js` در ایمپورت نسبی `.js` خطای `ERR_MODULE_NOT_FOUND` می‌دهد؛ اجرای مستقیم `node dist/index.js` پس از `tsc` پایدار و بدون loader اضافی کار می‌کند).
- **Node version روی محیط توسعه:** `v26.13.1`
- **پوشه‌های Legacy:** `src/bot/`, `src/services/`, `src/config/`, `src/middleware/`, `src/types/` در `tsconfig.json` exclude شده‌اند و در سیستم فعلی نقشی ندارند.

## وضعیت Logseq روی سیستم توسعه
- نسخه نصب‌شده فعال در Snap: `logseq 0.10.15` (File graph؛ برای نسخه اول مناسب نیست).
- نسخه DB Graph قبلاً با AppImage (`Logseq-linux-x86_64-2.0.2.AppImage`) در تاریخ `2026-11-23` اجرا شده و گراف آزمایشی DB با نام `Demo` در `~/logseq/graphs/Demo/db.sqlite` موجود است؛ اما فایل AppImage نسخه `2.0.2` در حال حاضر در `~/Downloads/PROGRAM/` وجود ندارد.
- هندلر `obsidian://` روی لینوکس: `obsidian.desktop` (`/home/pouria/.local/opt/obsidian/obsidian %U`).

## مغایرت‌های شناخته‌شده (M0)

| مورد | وضعیت | تصمیم |
|------|--------|--------|
| `02_Tools` در کنار `06_Tools` در والت | تأیید شد | تصمیم مالک لازم است، rename/move نشود |
| `07_Ideas.md` در ریشه والت | تأیید شد | بازبینی انسانی لازم است |
| `Untitled.canvas` و `Untitled 1.canvas` | تأیید شد | بازبینی انسانی لازم است |
| Merge conflict در والت محلی | تأیید شد — 6 local، 25 remote | تصمیم مالک لازم است |
| Token در git remote URL والت | **رفع شد** — URL پاک‌سازی شد | `BOT_TOKEN` و `GITHUB_TOKEN` باید rotate شوند |
| `encodeURI(filePath)` در GitHub API | **رفع شد در M1** | تبدیل به `encodeGitHubPath` (سگمنت‌به‌سگمنت) |
| Frontmatter فاقد `id/kind/topics/projects/updated_at` | **رفع شد در M1** | اضافه شد در `src/frontmatter.ts` |
| `STATUS_LIST` شامل موضوعات | **رفع شد در M1** | محدود به lifecycle (`inbox`, `to-read`, `processing`, `ready`) |
| `ALLOWED_USER_IDS` خالی = بدون محدودیت | **رفع شد در M1** | fail closed در startup (`process.exit(1)`) |
