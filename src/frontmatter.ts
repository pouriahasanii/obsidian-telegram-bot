import { randomUUID } from "crypto";
import * as yaml from "js-yaml";

export type NoteKind = "note" | "link" | "image" | "ebook" | "idea";

export type NoteStatus =
  | "inbox"
  | "to-read"
  | "processing"
  | "ready"
  | "archived";

export const LIFECYCLE_STATUSES: readonly NoteStatus[] = [
  "inbox",
  "to-read",
  "processing",
  "ready",
];

export const LEGACY_STATUS_VALUES = new Set<string>([
  "AI",
  "code",
  "design",
  "ebook",
  "learn",
  "reference",
]);

export interface NoteFrontmatter {
  id: string;
  title: string;
  kind: NoteKind;
  category: string;
  status: NoteStatus;
  source: string;
  author?: string;
  captured_at: string;
  updated_at: string;
  url?: string;
  image?: string;
  topics: string[];
  projects: string[];
  tags: string[];
}

export interface CreateTargetFrontmatterInput {
  title: string;
  category: string;
  status: NoteStatus;
  source: string;
  author?: string;
  url?: string;
  image?: string;
  hasText?: boolean;
  topics?: string[];
  projects?: string[];
  now?: Date;
  id?: string;
}

export interface ParsedNoteMarkdown {
  frontmatter: Record<string, unknown>;
  body: string;
  title?: string;
  url?: string;
  status: string;
  parseError?: string;
}

/**
 * Encode GitHub Contents API path segment-by-segment so '#' and '?' in titles
 * do not break URL path routing or cause 404 errors.
 */
export function encodeGitHubPath(filePath: string): string {
  return filePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function buildTags(
  category: string,
  status: string,
  source: string,
  existingTags: string[] = []
): string[] {
  const preserved = existingTags.filter(
    (t) =>
      typeof t === "string" &&
      t.trim().length > 0 &&
      !t.startsWith("status/") &&
      !t.startsWith("cat/") &&
      !t.startsWith("src/")
  );

  return Array.from(
    new Set([
      `cat/${category}`,
      `status/${status}`,
      `src/${source}`,
      ...preserved,
    ])
  );
}

export function detectKind(input: {
  url?: string;
  image?: string;
  hasText?: boolean;
}): NoteKind {
  if (input.url) return "link";
  if (input.image && !input.hasText) return "image";
  return "note";
}

export function createTargetFrontmatter(
  input: CreateTargetFrontmatterInput
): NoteFrontmatter {
  const iso = (input.now ?? new Date()).toISOString();
  const kind = detectKind({
    url: input.url,
    image: input.image,
    hasText: input.hasText,
  });

  const fm: NoteFrontmatter = {
    id: input.id ?? randomUUID(),
    title: input.title,
    kind,
    category: input.category,
    status: input.status,
    source: input.source,
    captured_at: iso,
    updated_at: iso,
    topics: input.topics ?? [],
    projects: input.projects ?? [],
    tags: buildTags(input.category, input.status, input.source),
  };

  if (input.author) fm.author = input.author;
  if (input.url) fm.url = input.url;
  if (input.image) fm.image = input.image;

  return fm;
}

/**
 * Safely read status from new or legacy notes without converting 'learn' automatically.
 */
export function readLegacyStatus(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "inbox";
  const val = raw.trim();
  const valid: string[] = ["inbox", "to-read", "processing", "ready", "archived"];
  if (valid.includes(val) || LEGACY_STATUS_VALUES.has(val)) {
    return val;
  }
  return val;
}

export function isLegacyStatus(status: string): boolean {
  return LEGACY_STATUS_VALUES.has(status);
}

export function isHubOrSystemFile(folderName: string, fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower === "readme.md") return true;
  return fileName === `${folderName}.md`;
}

/**
 * Parse note YAML frontmatter using js-yaml (never Regex) and extract body & metadata.
 */
export function parseNoteMarkdown(rawContent: string): ParsedNoteMarkdown {
  const clean = rawContent.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = clean.split("\n");

  let frontmatter: Record<string, unknown> = {};
  let body = clean;

  if (lines[0]?.trim() === "---") {
    let closeIdx = -1;
    for (let i = 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed === "---" || trimmed === "...") {
        closeIdx = i;
        break;
      }
    }

    if (closeIdx === -1) {
      return {
        frontmatter: {},
        body: clean,
        status: "inbox",
        parseError: "Unterminated YAML frontmatter",
      };
    }

    const yamlBlock = lines.slice(1, closeIdx).join("\n");
    body = lines.slice(closeIdx + 1).join("\n").replace(/^\n+/, "");

    try {
      const loaded = yaml.load(yamlBlock);
      if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) {
        frontmatter = loaded as Record<string, unknown>;
      } else if (loaded !== undefined && loaded !== null) {
        return {
          frontmatter: {},
          body,
          status: "inbox",
          parseError: "YAML frontmatter must be an object",
        };
      }
    } catch (err: unknown) {
      return {
        frontmatter: {},
        body,
        status: "inbox",
        parseError: err instanceof Error ? err.message : "YAMLException",
      };
    }
  }

  const headingMatch = body.match(/^#\s+(.+)$/m);
  const title =
    typeof frontmatter.title === "string" && frontmatter.title.trim()
      ? frontmatter.title.trim()
      : headingMatch?.[1]?.trim();

  const url =
    typeof frontmatter.url === "string" && frontmatter.url.trim()
      ? frontmatter.url.trim()
      : undefined;

  const status = readLegacyStatus(frontmatter.status);

  return {
    frontmatter,
    body,
    title,
    url,
    status,
  };
}

/**
 * Update status, tags, and updated_at consistently when archiving a note,
 * while preserving category and all other fields/body.
 */
export function applyArchiveToNote(
  rawContent: string,
  now: Date = new Date()
): string {
  const parsed = parseNoteMarkdown(rawContent);
  if (parsed.parseError) {
    throw new Error(`Cannot archive note with invalid YAML: ${parsed.parseError}`);
  }

  const fm: Record<string, unknown> = { ...parsed.frontmatter };
  const category =
    typeof fm.category === "string" && fm.category.trim()
      ? fm.category.trim()
      : "general";
  const source =
    typeof fm.source === "string" && fm.source.trim()
      ? fm.source.trim()
      : "telegram";

  const existingTags = Array.isArray(fm.tags)
    ? fm.tags.filter((t): t is string => typeof t === "string")
    : [];

  fm.status = "archived";
  fm.updated_at = now.toISOString();
  fm.tags = buildTags(category, "archived", source, existingTags);

  const yamlText = yaml.dump(fm, { lineWidth: -1 }).trim();
  const bodyPart = parsed.body ? `\n\n${parsed.body}` : "\n";
  return `---\n${yamlText}\n---${bodyPart}`;
}
