#!/usr/bin/env node
/**
 * Non-interactive Trello import script.
 *
 * USAGE:
 *   tsx run-trello-import.mjs <path-to-trello-export.json> [--dry-run]
 *
 * REQUIRED ENV (set in .env or export before running):
 *   LINEAR_API_KEY    - your Linear API key
 *   TRELLO_API_KEY    - your Trello API key
 *   TRELLO_API_TOKEN  - your Trello API token
 *
 * OPTIONAL ENV:
 *   LINEAR_TEAM_ID            - import into this existing team (skips team prompt)
 *   LINEAR_PROJECT_URL        - assign all issues to this project (full URL)
 *   ATTACHMENT_CACHE_DIR      - dir to cache downloaded attachments (default: attachments-cache/ next to JSON)
 *   MAP_LISTS_TO_STATUSES     - "true" (default) or "false"
 *   DISCARD_ARCHIVED_CARDS    - "true" (default) or "false"
 *   DISCARD_ARCHIVED_LISTS    - "true" (default) or "false"
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load .env
try {
  const env = readFileSync(resolve(__dirname, ".env"), "utf-8");
  for (const line of env.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const [key, ...rest] = trimmed.split("=");
    if (key && rest.length) {
      // Strip inline comments (e.g. `false  # default: true` → `false`)
      const raw = rest.join("=").trim();
      process.env[key.trim()] = raw.replace(/\s+#.*$/, "").trim();
    }
  }
} catch {}

const trelloJsonPath = process.argv[2];
if (!trelloJsonPath) {
  console.error("Usage: node run-trello-import.mjs <path-to-trello-export.json> [--dry-run]");
  process.exit(1);
}

const DRY_RUN = process.argv.includes("--dry-run") || process.env.DRY_RUN === "true";

const LINEAR_API_KEY = process.env.LINEAR_API_KEY;
const TRELLO_API_KEY = process.env.TRELLO_API_KEY;
const TRELLO_API_TOKEN = process.env.TRELLO_API_TOKEN;

if (!LINEAR_API_KEY) {
  console.error("Missing LINEAR_API_KEY in environment / .env");
  process.exit(1);
}

if (!TRELLO_API_KEY || !TRELLO_API_TOKEN) {
  console.error("Missing TRELLO_API_KEY or TRELLO_API_TOKEN in environment / .env");
  process.exit(1);
}

// Dynamically import compiled/ts-node modules
const { LinearClient } = await import("@linear/sdk");
const { TrelloJsonImporter } = await import("./src/importers/trelloJson/TrelloJsonImporter.ts");
const { importIssues } = await import("./src/importIssues.ts");

const mapListsToStatuses = process.env.MAP_LISTS_TO_STATUSES !== "false";
const discardArchivedCards = process.env.DISCARD_ARCHIVED_CARDS !== "false";
const discardArchivedLists = process.env.DISCARD_ARCHIVED_LISTS !== "false";

const importer = new TrelloJsonImporter(
  resolve(trelloJsonPath),
  mapListsToStatuses,
  discardArchivedCards,
  discardArchivedLists,
  DRY_RUN ? undefined : TRELLO_API_KEY, // skip attachment downloads in dry-run
  DRY_RUN ? undefined : TRELLO_API_TOKEN
);

// If LINEAR_TEAM_ID is set, patch importIssues to skip team selection prompt.
// Accepts either a team UUID or a team key (e.g. "FON").
if (process.env.LINEAR_TEAM_ID) {
  const { LinearClient } = await import("@linear/sdk");
  const client = new LinearClient({ apiKey: LINEAR_API_KEY });
  const allTeams = await client.paginate(client.teams, {});
  const teamIdOrKey = process.env.LINEAR_TEAM_ID.trim();
  const team = allTeams.find(t => t.id === teamIdOrKey || t.key === teamIdOrKey);
  if (!team) {
    console.error(`Team not found: "${teamIdOrKey}". Available teams:`);
    for (const t of allTeams) {
      console.error(`  [${t.key}] ${t.displayName} — id: ${t.id}`);
    }
    process.exit(1);
  }
  console.log(`Using team: [${team.key}] ${team.displayName} (${team.id})\n`);

  const resolvedTeamId = team.id;
  const inquirerMod = await import("inquirer");
  const inquirer = inquirerMod.default;
  // Resolve project UUID from URL if provided
  let resolvedProjectId;
  if (process.env.LINEAR_PROJECT_URL) {
    const projectUrlSlug = process.env.LINEAR_PROJECT_URL.trim().split("/").pop();
    const teamObj = await client.team(resolvedTeamId);
    const teamProjects = await teamObj.paginate(teamObj.projects, {});
    const matched = teamProjects.find(p => p.url?.includes(projectUrlSlug) || p.slugId === projectUrlSlug);
    if (matched) {
      resolvedProjectId = matched.id;
      console.log(`Using project: ${matched.name} (${matched.id})\n`);
    } else {
      console.warn(`Warning: project not found for URL: ${process.env.LINEAR_PROJECT_URL}`);
      console.warn(`Available projects: ${teamProjects.map(p => p.name).join(", ")}`);
    }
  }

  inquirer.prompt = async questions => {
    const answers = {};
    for (const q of [].concat(questions)) {
      if (q.name === "newTeam") {
        answers.newTeam = false;
      } else if (q.name === "targetTeamId") {
        answers.targetTeamId = resolvedTeamId;
      } else if (q.name === "includeComments") {
        answers.includeComments = false;
      } else if (q.name === "selfAssign") {
        answers.selfAssign = false;
      } else if (q.name === "targetAssignee") {
        answers.targetAssignee = "";
      } else if (q.name === "includeProject") {
        answers.includeProject = !!resolvedProjectId;
      } else if (q.name === "targetProjectId") {
        answers.targetProjectId = resolvedProjectId;
      } else if (typeof q.default !== "undefined") {
        answers[q.name] = q.default;
      } else {
        answers[q.name] = "";
      }
    }
    return answers;
  };
}

console.log(`Importing: ${trelloJsonPath}`);
console.log(`Map lists to statuses: ${mapListsToStatuses}`);
console.log(`Discard archived cards: ${discardArchivedCards}`);
console.log(`Discard archived lists: ${discardArchivedLists}`);
console.log();

if (DRY_RUN) {
  console.log("=== DRY RUN — no data will be sent to Linear ===\n");
  const data = await importer.import();
  const byStatus = {};
  let totalAttachments = 0;
  for (const issue of data.issues) {
    const s = issue.status ?? "(no status)";
    byStatus[s] = (byStatus[s] ?? 0) + 1;
    totalAttachments += issue.attachments?.length ?? 0;
  }
  console.log(`Issues:      ${data.issues.length}`);
  console.log(`Labels:      ${Object.keys(data.labels).length}`);
  console.log(`Attachments: ${totalAttachments}`);
  console.log(`Archived:    ${data.issues.filter(i => i.archived).length}`);
  console.log("\nBreakdown by list/status:");
  for (const [status, count] of Object.entries(byStatus)) {
    console.log(`  ${count.toString().padStart(4)}  ${status}`);
  }
} else {
  await importIssues(LINEAR_API_KEY, importer);
}
