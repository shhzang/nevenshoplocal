import type { Express } from "express";
import fs from "fs";
import path from "path";
import { ENV } from "./env";

// Build a filename → relative path index of all files in client/public/uploads
const UPLOADS_DIR = path.resolve(import.meta.dirname, "..", "..", "client", "public", "uploads");
const localFileIndex: Map<string, string> = new Map();

function buildLocalFileIndex() {
  function walk(dir: string, base: string) {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.join(base, entry.name).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        localFileIndex.set(entry.name, rel);
      }
    }
  }
  walk(UPLOADS_DIR, "");
}

// Strip hash suffix from manus-storage filenames: "banner-5_e75a6cd1.jpg" → "banner-5.jpg"
function stripHash(filename: string): string {
  return filename.replace(/_[a-f0-9]{7,8}(?=\.\w+$)/, "");
}

function findLocalFile(storageKey: string): string | null {
  const filename = path.basename(storageKey);
  const entries = Array.from(localFileIndex.entries());

  // Try exact match first
  let match = entries.find(([, rel]) => rel.endsWith(storageKey) || rel === storageKey);
  if (match) return match[1];

  // Try matching filename directly
  if (localFileIndex.has(filename)) {
    return localFileIndex.get(filename)!;
  }

  // Try without hash suffix
  const stripped = stripHash(filename);
  if (stripped !== filename && localFileIndex.has(stripped)) {
    return localFileIndex.get(stripped)!;
  }

  // Try substring match (for files like banner-5.jpg matching banner-5_e75a6cd1.jpg)
  match = entries.find(([name]) => stripHash(name) === stripped);
  if (match) return match[1];

  // Search subdirectories for partial match
  const keyLower = storageKey.toLowerCase();
  match = entries.find(([name, rel]) =>
    rel.toLowerCase().includes(keyLower) ||
    keyLower.includes(name.toLowerCase().replace(/\.[^.]+$/, ""))
  );
  if (match) return match[1];

  return null;
}

// Build index at startup
buildLocalFileIndex();
console.log(`[StorageProxy] Indexed ${localFileIndex.size} local files in uploads/`);

export function registerStorageProxy(app: Express) {
  app.get("/manus-storage/*", async (req, res) => {
    const key = (req.params as Record<string, string>)[0];
    if (!key) {
      res.status(400).send("Missing storage key");
      return;
    }

    // Try local file first if forge API is not configured
    if (!ENV.forgeApiUrl || !ENV.forgeApiKey) {
      const localPath = findLocalFile(key);
      if (localPath) {
        const fullPath = path.join(UPLOADS_DIR, localPath);
        const ext = path.extname(fullPath).toLowerCase();
        const mimeTypes: Record<string, string> = {
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".png": "image/png",
          ".webp": "image/webp",
          ".svg": "image/svg+xml",
          ".gif": "image/gif",
          ".ico": "image/x-icon",
        };
        res.set("Content-Type", mimeTypes[ext] || "application/octet-stream");
        res.set("Cache-Control", "public, max-age=86400");
        const stream = fs.createReadStream(fullPath);
        stream.pipe(res);
        stream.on("error", () => {
          if (!res.headersSent) res.status(404).send("File not found");
        });
        return;
      }
      res.status(404).send(`Local file not found: ${key}`);
      return;
    }

    try {
      const forgeUrl = new URL(
        "v1/storage/presign/get",
        ENV.forgeApiUrl.replace(/\/+$/, "") + "/",
      );
      forgeUrl.searchParams.set("path", key);

      const forgeResp = await fetch(forgeUrl, {
        headers: { Authorization: `Bearer ${ENV.forgeApiKey}` },
      });

      if (!forgeResp.ok) {
        const body = await forgeResp.text().catch(() => "");
        console.error(`[StorageProxy] forge error: ${forgeResp.status} ${body}`);
        res.status(502).send("Storage backend error");
        return;
      }

      const { url } = (await forgeResp.json()) as { url: string };
      if (!url) {
        res.status(502).send("Empty signed URL from backend");
        return;
      }

      res.set("Cache-Control", "no-store");
      res.redirect(307, url);
    } catch (err) {
      console.error("[StorageProxy] failed:", err);
      res.status(502).send("Storage proxy error");
    }
  });
}
