import fs from "node:fs";
import path from "node:path";

const PUBLIC_DIR = path.join(process.cwd(), "public");
const LOCAL_ROOTS = new Set(["uploads", "home-assets"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);
const DRAWING_EXTENSIONS = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".dwg", ".dxf"]);

/**
 * Only accepts a single local file name below /uploads or /home-assets.
 * The original nested path is intentionally discarded; callers never get to
 * traverse outside the public asset directories.
 */
function safeBasename(value: string): string | null {
  const normalized = value.replace(/\\/g, "/");
  if (!normalized.startsWith("/") || normalized.includes("..")) return null;
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const basename = parts[parts.length - 1];
  if (!basename || basename === "." || basename === "..") return null;
  return basename;
}

function localRoot(value: string): string | null {
  const normalized = value.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  const root = parts[0];
  return LOCAL_ROOTS.has(root) ? root : null;
}

function fileExists(root: string, basename: string): boolean {
  try {
    return fs.statSync(path.join(PUBLIC_DIR, root, basename)).isFile();
  } catch {
    return false;
  }
}

function extensionOf(basename: string): string {
  return path.extname(basename).toLowerCase();
}

/**
 * Server-side selection for equipment images.
 *
 * 1. Use the original /uploads file only when it really exists.
 * 2. If the original is missing, use the same-name /home-assets file only when
 *    it really exists.
 * 3. Return null when neither exists, so the client renders the placeholder
 *    immediately instead of trying a known-404 URL first.
 */
export function resolveEquipmentImageSrc(src: string | null | undefined): string | null {
  const value = (src || "").trim();
  if (!value || !value.startsWith("/")) return null;
  const basename = safeBasename(value);
  const root = localRoot(value);
  if (!basename || !root) return null;
  if (fileExists(root, basename)) return `/${root}/${basename}`;
  if (root === "uploads" && fileExists("home-assets", basename)) {
    return `/home-assets/${basename}`;
  }
  return null;
}

/**
 * Validate a public technical-media reference. Only local files below
 * /uploads or /home-assets with an allowed extension are returned.
 * Missing files, traversal attempts, remote URLs and non-media formats are
 * rejected rather than rendered as broken links/images.
 */
export function resolvePublicMediaUrl(
  raw: string | null | undefined,
  kind: "image" | "drawing"
): string | null {
  const value = (raw || "").trim();
  if (!value || !value.startsWith("/")) return null;
  const basename = safeBasename(value);
  const root = localRoot(value);
  if (!basename || !root) return null;
  const extension = extensionOf(basename);
  const allowed = kind === "image" ? IMAGE_EXTENSIONS : DRAWING_EXTENSIONS;
  if (!allowed.has(extension)) return null;
  if (fileExists(root, basename)) return `/${root}/${basename}`;
  if (root === "uploads" && fileExists("home-assets", basename)) {
    return `/home-assets/${basename}`;
  }
  return null;
}

/**
 * Parses an existing JSON array/text field without throwing. A non-JSON value
 * is accepted only as a single local path candidate; it still has to pass the
 * media URL validation above.
 */
export function parsePublicMediaList(raw: string | null | undefined): string[] {
  const value = (raw || "").trim();
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    }
    if (typeof parsed === "string" && parsed.trim()) return [parsed];
    return [];
  } catch {
    return value.startsWith("/") ? [value] : [];
  }
}

export function resolvePublicMediaList(
  raw: string | null | undefined,
  kind: "image" | "drawing",
  max = 8
): string[] {
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const candidate of parsePublicMediaList(raw)) {
    const url = resolvePublicMediaUrl(candidate, kind);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    resolved.push(url);
    if (resolved.length >= max) break;
  }
  return resolved;
}
