/**
 * Patch script: find all issues in a Linear project that still have Trello
 * attachment URLs and replace them with uploaded Linear asset URLs.
 *
 * Usage:
 *   pnpm exec tsx patch-trello-urls.mjs [--dry-run]
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env
const env = readFileSync(path.join(__dirname, ".env"), "utf-8");
for (const line of env.split("\n")) {
  const t = line.trim();
  if (!t || t.startsWith("#")) {
    continue;
  }
  const [k, ...r] = t.split("=");
  if (k && r.length) {
    process.env[k.trim()] = r
      .join("=")
      .trim()
      .replace(/\s+#.*$/, "")
      .trim();
  }
}

const DRY_RUN = process.argv.includes("--dry-run");

// These must be set in .env:
//   LINEAR_PROJECT_URL  - full Linear project URL (used to resolve PROJECT_ID)
//   ATTACHMENT_CACHE_DIR - path to the attachments-cache directory
//   TRELLO_JSON_PATH    - path to the Trello board JSON export
const ATTACHMENT_CACHE_DIR = process.env.ATTACHMENT_CACHE_DIR;
const TRELLO_JSON = process.env.TRELLO_JSON_PATH;

if (!ATTACHMENT_CACHE_DIR || !TRELLO_JSON) {
  console.error("Missing required env vars: ATTACHMENT_CACHE_DIR, TRELLO_JSON_PATH");
  process.exit(1);
}

const { LinearClient } = await import("@linear/sdk");
const client = new LinearClient({ apiKey: process.env.LINEAR_API_KEY });

// Resolve project ID from LINEAR_PROJECT_URL
if (!process.env.LINEAR_PROJECT_URL) {
  console.error("Missing required env var: LINEAR_PROJECT_URL");
  process.exit(1);
}
const projectUrlSlug = process.env.LINEAR_PROJECT_URL.trim().split("/").pop();
const allTeams = await client.paginate(client.teams, {});
let PROJECT_ID;
for (const team of allTeams) {
  const projects = await team.paginate(team.projects, {});
  const match = projects.find(p => p.url?.includes(projectUrlSlug) || p.slugId === projectUrlSlug);
  if (match) {
    PROJECT_ID = match.id;
    break;
  }
}
if (!PROJECT_ID) {
  console.error(`Could not resolve project from LINEAR_PROJECT_URL: ${process.env.LINEAR_PROJECT_URL}`);
  process.exit(1);
}

// Build card lookup from Trello JSON
const trelloData = JSON.parse(readFileSync(TRELLO_JSON, "utf-8"));
const cardById = new Map(trelloData.cards.map(c => [c.id, c]));

// Build cache map
const cacheMap = new Map();
for (const file of (await import("node:fs")).readdirSync(ATTACHMENT_CACHE_DIR)) {
  cacheMap.set(file, path.join(ATTACHMENT_CACHE_DIR, file));
}
console.log(`Loaded ${cacheMap.size} cached attachments\n`);

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function getMimeType(name) {
  const ext = name.split(".").pop()?.toLowerCase();
  const map = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    pdf: "application/pdf",
    otf: "font/otf",
    ttf: "font/ttf",
    woff: "font/woff",
    woff2: "font/woff2",
  };
  return map[ext] ?? "application/octet-stream";
}

// Fetch all issues in project that contain trello.com/1/cards URLs
console.log("Fetching issues from project...");
const project = await client.project(PROJECT_ID);
let cursor;
let total = 0;
let fixed = 0;
let skipped = 0;

while (true) {
  const issues = await project.issues({
    first: 50,
    after: cursor,
    filter: { description: { contains: "trello.com/1/cards" } },
  });

  for (const issue of issues.nodes) {
    total++;
    const fullIssue = await client.issue(issue.id);
    const desc = (await fullIssue.description) ?? "";

    // Extract the Trello card ID from URLs in the description
    const cardIdMatch = desc.match(/trello\.com\/1\/cards\/([a-f0-9]+)\//);
    if (!cardIdMatch) {
      skipped++;
      continue;
    }
    const cardId = cardIdMatch[1];
    const card = cardById.get(cardId);
    if (!card) {
      skipped++;
      continue;
    }

    let updatedDesc = desc;
    let changed = false;

    for (const att of card.attachments ?? []) {
      const cacheFilename = `${cardId}_${att.id}_${att.name}`;
      const cachedPath = cacheMap.get(cacheFilename);
      if (!cachedPath) {
        continue;
      }

      const mimeType = getMimeType(att.name);
      const data = readFileSync(cachedPath);

      if (DRY_RUN) {
        const pattern = new RegExp(`!?\\[${escapeRegex(att.name)}\\]\\(<?${escapeRegex(att.url)}>?\\)`, "g");
        const matches = [...updatedDesc.matchAll(pattern)];
        if (matches.length) {
          console.log(`  [DRY] ${issue.identifier} — would replace ${matches.length}x "${att.name}"`);
          changed = true;
        }
        continue;
      }

      // Upload to Linear
      const upload = await client.fileUpload(mimeType, att.name, data.length);
      if (!upload.success || !upload.uploadFile) {
        continue;
      }

      const { uploadUrl, assetUrl, headers: uploadHeaders } = upload.uploadFile;
      const headers = { "Content-Type": mimeType, "Content-Length": String(data.length) };
      for (const h of uploadHeaders) {
        headers[h.key] = h.value;
      }

      const putRes = await fetch(uploadUrl, { method: "PUT", headers, body: data, duplex: "half" });
      if (!putRes.ok) {
        continue;
      }

      const isImage = mimeType.startsWith("image/");
      const replacement = isImage ? `![${att.name}](${assetUrl})` : `[${att.name}](${assetUrl})`;
      const pattern = new RegExp(`!?\\[${escapeRegex(att.name)}\\]\\(<?${escapeRegex(att.url)}>?\\)`, "g");
      const newDesc = updatedDesc.replace(pattern, replacement);
      if (newDesc !== updatedDesc) {
        updatedDesc = newDesc;
        changed = true;
      }
    }

    if (changed && !DRY_RUN) {
      await client.updateIssue(issue.id, { description: updatedDesc });
      console.log(`  ✓ Fixed ${issue.identifier} — ${issue.title}`);
      fixed++;
    } else if (!changed) {
      skipped++;
    }
  }

  if (!issues.pageInfo.hasNextPage) {
    break;
  }
  cursor = issues.pageInfo.endCursor;
}

console.log(`\nDone. Scanned ${total} issues with Trello URLs. Fixed: ${fixed}. Skipped: ${skipped}.`);
if (DRY_RUN) {
  console.log("(dry run — no changes made)");
}
