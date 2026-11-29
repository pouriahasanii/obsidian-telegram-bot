import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import {
  LIFECYCLE_STATUSES,
  applyArchiveToNote,
  createTargetFrontmatter,
  encodeGitHubPath,
  isHubOrSystemFile,
  isLegacyStatus,
  parseNoteMarkdown,
  readLegacyStatus,
} from "../src/frontmatter.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURES_DIR = path.join(__dirname, "fixtures");

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8");
}

describe("encodeGitHubPath (segment-by-segment)", () => {
  test("عنوان دارای # و ? و متن فارسی سگمنت‌به‌سگمنت encode می‌شود و slash حفظ می‌شود", () => {
    const encoded = encodeGitHubPath("02_AI/2026-11-26_Note #1: Why AI?_ab12c.md");
    expect(encoded).toBe(
      "02_AI/2026-11-26_Note%20%231%3A%20Why%20AI%3F_ab12c.md"
    );
    expect(encoded).not.toContain("#");
    expect(encoded).not.toContain("?");
    expect(encoded.split("/")).toHaveLength(2);
  });

  test("مسیر فارسی آرشیو درست encode می‌شود", () => {
    const encoded = encodeGitHubPath("99_Archive/02_AI/یادداشت #۱؟.md");
    expect(encoded.split("/")).toHaveLength(3);
    expect(encoded).not.toContain("#");
    expect(encoded).not.toContain("؟");
  });
});

describe("LIFECYCLE_STATUSES & createTargetFrontmatter", () => {
  test("STATUS_LIST فقط چرخه عمر دارد و شامل archived یا موضوعات نیست", () => {
    expect(LIFECYCLE_STATUSES).toEqual(["inbox", "to-read", "processing", "ready"]);
  });

  test("یادداشت جدید با URL دارای : تمام فیلدهای هدف (id, kind, topics, projects, updated_at) را دارد", () => {
    const fm = createTargetFrontmatter({
      title: "سرویس تست",
      category: "code",
      status: "to-read",
      source: "web",
      url: "https://example.com:8443/docs?a=1:2",
      hasText: true,
    });

    expect(fm.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(fm.kind).toBe("link");
    expect(fm.url).toBe("https://example.com:8443/docs?a=1:2");
    expect(fm.topics).toEqual([]);
    expect(fm.projects).toEqual([]);
    expect(fm.captured_at).toBe(fm.updated_at);
    expect(fm.tags).toEqual(["cat/code", "status/to-read", "src/web"]);
  });

  test("عکس بدون متن و لینک، kind=image می‌گیرد", () => {
    const fm = createTargetFrontmatter({
      title: "عکس تلگرام",
      category: "design",
      status: "inbox",
      source: "telegram",
      image: "assets/2026-11-26_pic.jpg",
      hasText: false,
    });
    expect(fm.kind).toBe("image");
    expect(fm.image).toBe("assets/2026-11-26_pic.jpg");
  });
});

describe("Fixtures: URL با :, عنوان با #/?، فارسی، عکس، Hub، Legacy و Archive", () => {
  test("خواندن fixture دارای URL با colon و متن فارسی", () => {
    const parsed = parseNoteMarkdown(readFixture("url-with-colon.md"));
    expect(parsed.parseError).toBeUndefined();
    expect(parsed.url).toBe("https://example.com:8443/docs?ref=a:b");
    expect(parsed.title).toBe("سرویس با پورت: راهنمای کامل");
    expect(parsed.status).toBe("to-read");
  });

  test("خواندن fixture دارای # و ? در عنوان", () => {
    const parsed = parseNoteMarkdown(readFixture("hash-question-title.md"));
    expect(parsed.parseError).toBeUndefined();
    expect(parsed.title).toBe("Note #1: Why AI?");
  });

  test("خواندن fixture عکس فارسی", () => {
    const parsed = parseNoteMarkdown(readFixture("persian-photo-note.md"));
    expect(parsed.parseError).toBeUndefined();
    expect(parsed.frontmatter.kind).toBe("image");
    expect(parsed.frontmatter.image).toBe("assets/2026-11-26_img01.jpg");
  });

  test("تشخیص Hub پوشه و README برای عدم ورود به صف Train", () => {
    expect(isHubOrSystemFile("02_AI", "02_AI.md")).toBe(true);
    expect(isHubOrSystemFile("00_Inbox", "00_Inbox.md")).toBe(true);
    expect(isHubOrSystemFile("00_Inbox", "README.md")).toBe(true);
    expect(isHubOrSystemFile("00_Inbox", "2026-11-26_Note.md")).toBe(false);
    expect(readFixture("02_AI.md")).toContain("Dashboard.base#02_AI");
  });

  test("خواندن یادداشت Legacy بدون id/kind/topics و بدون تبدیل خودکار learn", () => {
    const parsed = parseNoteMarkdown(readFixture("legacy-status.md"));
    expect(parsed.parseError).toBeUndefined();
    expect(parsed.status).toBe("AI");
    expect(isLegacyStatus(parsed.status)).toBe(true);
    expect(readLegacyStatus("learn")).toBe("learn");
  });

  test("هنگام Archive هم status، هم tags و هم updated_at یکجا اصلاح می‌شوند و category ثابت می‌ماند", () => {
    const legacyRaw = readFixture("legacy-status.md");
    const archivedRaw = applyArchiveToNote(
      legacyRaw,
      new Date("2026-11-26T10:00:00.000Z")
    );
    const reparsed = parseNoteMarkdown(archivedRaw);

    expect(reparsed.parseError).toBeUndefined();
    expect(reparsed.frontmatter.category).toBe("ai");
    expect(reparsed.frontmatter.status).toBe("archived");
    expect(reparsed.frontmatter.updated_at).toBe("2026-11-26T10:00:00.000Z");
    expect(reparsed.frontmatter.tags).toContain("cat/ai");
    expect(reparsed.frontmatter.tags).toContain("status/archived");
    expect(reparsed.frontmatter.tags).toContain("src/github");
    expect(reparsed.frontmatter.tags).not.toContain("status/AI");
    expect(reparsed.body).toContain("متن فارسی قدیمی");
  });
});
