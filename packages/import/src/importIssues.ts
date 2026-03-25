/* eslint-disable no-console */
import { LinearClient } from "@linear/sdk";
import chalk from "chalk";
import { format } from "date-fns";
import inquirer from "inquirer";
import uniq from "lodash/uniq.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import ora from "ora";
import { handleLabels } from "./helpers/labelManager.ts";
import type { Comment, Importer, ImportResult } from "./types.ts";
import { replaceImagesInMarkdown } from "./utils/replaceImages.ts";

type Id = string;

interface ImportAnswers {
  newTeam: boolean;
  includeComments?: boolean;
  includeProject?: string;
  selfAssign?: boolean;
  targetAssignee?: string;
  targetProjectId?: boolean;
  targetTeamId?: string;
  teamName?: string;
}

enum IssueStatus {
  Backlog = "backlog",
  Started = "started",
  Completed = "completed",
}

const defaultStateColors: Record<IssueStatus, string> = {
  [IssueStatus.Backlog]: "#bec2c8",
  [IssueStatus.Started]: "#f2c94c",
  [IssueStatus.Completed]: "#5e6ad2",
};

/**
 * Import issues into Linear via the API.
 */
export const importIssues = async (apiKey: string, importer: Importer, apiUrl?: string): Promise<void> => {
  const client = new LinearClient({ apiKey, apiUrl });
  console.info("Parsing import data...");
  const importData = await importer.import();
  console.info(`  → ${importData.issues.length} issues, ${Object.keys(importData.labels).length} labels\n`);

  const viewerQuery = await client.viewer;

  let spinner = ora("Fetching teams and users").start();

  const allTeams = await client.paginate(client.teams, {});
  allTeams.sort((a, b) => a.displayName.localeCompare(b.displayName));

  const allUsers = await client.paginate(client.users, { includeDisabled: false });

  spinner.stop();
  const viewer = viewerQuery?.id;

  // Prompt the user to either get or create a team
  const importAnswers = await inquirer.prompt<ImportAnswers>([
    {
      type: "confirm",
      name: "newTeam",
      message: "Do you want to create a new team for imported issues?",
      default: true,
    },
    {
      type: "input",
      name: "teamName",
      message: "Name of the team:",
      default: importer.defaultTeamName || importer.name,
      when: (answers: ImportAnswers) => {
        return answers.newTeam;
      },
    },
    {
      type: "list",
      name: "targetTeamId",
      message: "Import into team:",
      choices: async () => {
        return allTeams.map(team => ({
          name: `[${team.key}] ${team.displayName}`,
          value: team.id,
        }));
      },
      when: (answers: ImportAnswers) => {
        return !answers.newTeam;
      },
    },
    {
      type: "confirm",
      name: "includeProject",
      message: "Do you want to import to a specific project?",
      when: async (answers: ImportAnswers) => {
        // if no team is selected then don't show projects screen
        if (!answers.targetTeamId) {
          return false;
        }

        const team = await client.team(answers.targetTeamId);
        const teamProjects = await team?.projects();

        const projects = teamProjects?.nodes ?? [];
        return projects.length > 0;
      },
    },
    {
      type: "list",
      name: "targetProjectId",
      message: "Import into project:",
      choices: async (answers: ImportAnswers) => {
        // if no team is selected then don't show projects screen
        if (!answers.targetTeamId) {
          return false;
        }

        const team = await client.team(answers.targetTeamId);
        const teamProjects = await team?.projects();

        const projects = teamProjects?.nodes ?? [];
        return projects.map(project => ({
          name: project.name,
          value: project.id,
        }));
      },
      when: (answers: ImportAnswers) => {
        return answers.includeProject;
      },
    },
    {
      type: "confirm",
      name: "includeComments",
      message: "Do you want to include comments in the issue description?",
      when: () => {
        return !!importData.issues.find(issue => issue.comments && issue.comments.length > 0);
      },
    },
    {
      type: "confirm",
      name: "selfAssign",
      message: "Do you want to assign these issues to yourself?",
      default: true,
    },
    {
      type: "list",
      name: "targetAssignee",
      message: "Assign to user:",
      choices: () => {
        const map = allUsers.map(user => ({
          name: user.name,
          value: user.id,
        }));

        map.unshift({ name: "[Unassigned]", value: "" });
        map.unshift({ name: "[Provided assignee]", value: "{{assignee}}" });

        return map;
      },
      when: (answers: ImportAnswers) => {
        return !answers.selfAssign;
      },
    },
  ]);

  let teamKey: string | undefined;
  let teamId: Id | undefined;
  if (importAnswers.newTeam) {
    // Create a new team
    const teamResponse = await client.createTeam({
      name: importAnswers.teamName as string,
    });
    const team = await teamResponse?.team;

    teamKey = team?.key;
    teamId = team?.id;
  } else {
    // Use existing team
    const existingTeam = allTeams?.find(team => team.id === importAnswers.targetTeamId);

    teamKey = existingTeam?.key;
    teamId = importAnswers.targetTeamId as string;
  }

  if (!teamId) {
    throw new Error("No team id found");
  }

  const teamInfo = await client.team(teamId);
  const organization = await client.organization;

  spinner = ora("Fetching labels").start();

  const allTeamLabels = await teamInfo.paginate(teamInfo.labels, {});
  const allWorkspaceLabels = await client.paginate(organization.labels, {});

  spinner.stop();
  console.info(`Fetched ${allTeamLabels.length + allWorkspaceLabels.length} existing labels`);
  spinner = ora("Fetching workflow states").start();

  const workflowStates = await teamInfo?.states();

  spinner.stop();
  console.info(`Fetched ${workflowStates?.nodes?.length ?? 0} workflow states`);
  spinner = ora("Updating labels").start();

  const projectId = importAnswers.targetProjectId;
  const labelMapping = await handleLabels(client, importData, teamId, [...allTeamLabels, ...allWorkspaceLabels]);

  const existingStateMap = {} as { [name: string]: string };
  for (const state of workflowStates?.nodes ?? []) {
    const stateName = state.name?.toLowerCase();
    if (stateName && state.id && !existingStateMap[stateName]) {
      existingStateMap[stateName] = state.id;
    }
  }

  const existingUserMapByName = {} as { [name: string]: string };
  const existingUserMapByEmail = {} as { [email: string]: string };
  for (const user of allUsers) {
    const userName = user.name?.toLowerCase();
    if (userName && !existingUserMapByName[userName]) {
      existingUserMapByName[userName] = user.id;
    }

    if (!existingUserMapByEmail[user.email]) {
      existingUserMapByEmail[user.email] = user.id;
    }
  }

  spinner.stop();
  console.info(`Label mapping ready (${Object.keys(labelMapping).length} labels)\n`);

  // Resume support: track which issues (by Trello URL) have already been created
  const progressFile = resolvePath(process.cwd(), "import-progress.json");
  const progress: Record<string, string> = existsSync(progressFile)
    ? JSON.parse(readFileSync(progressFile, "utf-8"))
    : {};
  const resuming = Object.keys(progress).length > 0;
  const total = importData.issues.length;
  if (resuming) {
    console.info(`Resuming: ${Object.keys(progress).length} issues already imported, skipping...\n`);
  }

  console.info(`Starting import of ${total} issues...\n`);
  let issueCursor = 0;

  // Create issues
  for (const issue of importData.issues) {
    // Skip replaceImagesInMarkdown when the issue has attachments — the attachment upload
    // step handles URL replacement itself, and Trello image URLs require OAuth auth anyway.
    const issueDescription =
      issue.description && !issue.attachments?.length
        ? await replaceImagesInMarkdown(client, issue.description, importData.resourceURLSuffix)
        : issue.description;

    const description =
      importAnswers.includeComments && issue.comments
        ? await buildComments(client, issueDescription || "", issue.comments, importData)
        : issueDescription;

    const labelIds = issue.labels ? uniq(issue.labels.map(labelId => labelMapping[labelId].id)) : undefined;

    let stateId = !!issue.status ? existingStateMap[issue.status.toLowerCase()] : undefined;
    // Create a new state since one doesn't already exist with this name
    if (!stateId && issue.status) {
      let stateType = IssueStatus.Backlog;
      if (issue.completedAt) {
        stateType = IssueStatus.Completed;
      } else if (issue.startedAt) {
        stateType = IssueStatus.Started;
      }
      const newStateResult = await client.createWorkflowState({
        name: issue.status,
        teamId,
        color: defaultStateColors[stateType],
        type: stateType,
      });
      if (newStateResult?.success) {
        const newState = await newStateResult.workflowState;
        if (newState?.id) {
          existingStateMap[issue.status.toLowerCase()] = newState.id;
          stateId = newState.id;
        }
      }
    }

    const issueAssigneeId = issue.assigneeId?.toLowerCase();
    const existingAssigneeId: Id | undefined = !!issueAssigneeId
      ? (existingUserMapByEmail[issueAssigneeId] ?? existingUserMapByName[issueAssigneeId])
      : undefined;

    let assigneeId: Id | undefined;
    if (importAnswers.selfAssign) {
      assigneeId = viewer;
    } else if (importAnswers.targetAssignee === "{{assignee}}") {
      assigneeId = existingAssigneeId;
    } else {
      assigneeId = importAnswers.targetAssignee || undefined;
    }

    const formattedDueDate = issue.dueDate ? format(issue.dueDate, "yyyy-MM-dd") : undefined;

    try {
      // Skip issues already created in a previous run
      if (issue.url && progress[issue.url]) {
        issueCursor++;
        console.info(`  [${issueCursor}/${total}] SKIP (already imported) — ${issue.title}`);
        continue;
      }

      const createdIssue = await createIssueWithRetries(client, {
        teamId,
        projectId: projectId ? (projectId as unknown as string) : undefined,
        title: issue.title,
        description,
        priority: issue.priority,
        labelIds,
        stateId,
        assigneeId,
        createdAt: issue.createdAt,
        completedAt: issue.completedAt,
        dueDate: formattedDueDate,
        estimate: issue.estimate,
      });

      if (issue.archived) {
        await (await createdIssue.issue)?.archive();
      }

      // Upload attachments then replace all Trello URLs with Linear asset URLs in one updateIssue.
      // We always update the description wholesale so any broken embeds from createIssue are overwritten.
      if (issue.attachments?.length) {
        const linearIssue = await createdIssue.issue;
        if (linearIssue) {
          let updatedDescription = description ?? "";
          let descriptionChanged = false;

          for (const att of issue.attachments) {
            try {
              const size = att.data.length;
              const upload = await client.fileUpload(att.mimeType, att.name, size);
              if (!upload.success || !upload.uploadFile) {
                continue;
              }

              const { uploadUrl, assetUrl, headers: uploadHeaders } = upload.uploadFile;
              const headers: Record<string, string> = { "Content-Type": att.mimeType, "Content-Length": String(size) };
              for (const h of uploadHeaders) {
                headers[h.key] = h.value;
              }

              const putRes = await fetch(uploadUrl, {
                method: "PUT",
                headers,
                body: att.data,
                duplex: "half",
              } as RequestInit);
              if (!putRes.ok) {
                continue;
              }

              const isImage = att.mimeType.startsWith("image/");
              const replacement = isImage ? `![${att.name}](${assetUrl})` : `[${att.name}](${assetUrl})`;
              const trelloUrlPattern = new RegExp(
                `!?\\[${escapeRegex(att.name)}\\]\\(<?${escapeRegex(att.trelloUrl)}>?\\)`,
                "g"
              );
              const newDescription = updatedDescription.replace(trelloUrlPattern, replacement);
              if (newDescription !== updatedDescription) {
                updatedDescription = newDescription;
                descriptionChanged = true;
              }
            } catch {
              // Skip failed uploads silently; don't abort the import
            }
          }

          if (descriptionChanged) {
            await client.updateIssue(linearIssue.id, { description: updatedDescription });
          }
        }
      }

      issueCursor++;
      const pct = Math.round((issueCursor / total) * 100);
      console.info(`  [${issueCursor}/${total}] ${pct}% — ${issue.title}`);

      // Persist progress so we can resume if interrupted
      if (issue.url) {
        const linearIssueForProgress = await createdIssue.issue;
        if (linearIssueForProgress?.id) {
          progress[issue.url] = linearIssueForProgress.id;
          writeFileSync(progressFile, JSON.stringify(progress, null, 2));
        }
      }
    } catch (error) {
      console.error(`  ✗ Failed: ${issue.title} — ${error.message}`);
      throw error;
    }
  }

  console.info(chalk.green(`✓ ${total} issues imported to your team: https://linear.app/team/${teamKey}/all`));
};

const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Build comments into issue description
const buildComments = async (
  client: LinearClient,
  description: string,
  comments: Comment[],
  importData: ImportResult
) => {
  const newComments: string[] = [];
  for (const comment of comments) {
    const user = importData.users[comment.userId];
    const date = comment.createdAt ? comment.createdAt.toISOString().split("T")[0] : undefined;

    const body = await replaceImagesInMarkdown(client, comment.body || "", importData.resourceURLSuffix);
    newComments.push(`**${user.name}**${" " + date}\n\n${body}\n`);
  }
  return `${description}\n\n---\n\n${newComments.join("\n\n")}`;
};

const createIssueWithRetries = async (
  client: LinearClient,
  input: Parameters<LinearClient["createIssue"]>[0],
  retries = 3
): ReturnType<LinearClient["createIssue"]> => {
  try {
    return await client.createIssue(input);
  } catch (error) {
    if (error.type === "Ratelimited" && retries > 0) {
      // Hard-coded to 1 minute for now; when we do LIN-17685, we can use the X-RateLimit-Endpoint-Requests-Remaining
      // header to find out how long to wait.
      await new Promise(resolve => setTimeout(resolve, 60000));
      return createIssueWithRetries(client, input, retries - 1);
    } else {
      throw error;
    }
  }
};
