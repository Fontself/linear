/* eslint-disable no-console */
import fs from "fs";
import path from "path";
import type { Comment, Importer, ImportResult, IssueAttachment } from "../../types.ts";

const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".txt": "text/plain",
};

function getMimeType(filename: string): string {
  const ext = filename.slice(filename.lastIndexOf(".")).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

type TrelloLabelColor = "green" | "yellow" | "orange" | "red" | "purple" | "blue" | "sky" | "lime" | "pink" | "black";

interface TrelloCard {
  name: string;
  desc: string;
  shortUrl: string;
  closed: boolean;
  labels: {
    id: string;
    idBoard: string;
    name: string;
    color: TrelloLabelColor;
  }[];
  attachments: {
    id: string;
    name: string;
    url: string;
  }[];
  id: string;
  idList: string;
}

interface TrelloList {
  id: string;
  name: string;
  closed: boolean;
}

interface TrelloChecklist {
  id: string;
  idCard: string;
  checkItems: {
    name: string;
    state: "incomplete" | "complete";
    pos: number;
  }[];
}

interface TrelloComment {
  text: string;
  card: { id: string };
}

interface TrelloCommentAction {
  type: "commentCard";
  memberCreator?: { id: string; fullName: string; avatarUrl: string };
  data: TrelloComment;
  date: string;
}

export class TrelloJsonImporter implements Importer {
  public constructor(
    filePath: string,
    mapListsToStatuses: boolean,
    discardArchivedCards: boolean,
    discardArchivedLists: boolean,
    trelloApiKey?: string,
    trelloApiToken?: string
  ) {
    this.filePath = filePath;
    this.mapListsToStatuses = mapListsToStatuses;
    this.discardArchivedCards = discardArchivedCards;
    this.discardArchivedLists = discardArchivedLists;
    this.trelloApiKey = trelloApiKey;
    this.trelloApiToken = trelloApiToken;
  }

  public get name(): string {
    return "Trello (JSON)";
  }

  public get defaultTeamName(): string {
    return "Trello";
  }

  public import = async (): Promise<ImportResult> => {
    const bytes = fs.readFileSync(this.filePath);
    const data = JSON.parse(bytes as unknown as string);

    const today = new Date().toISOString().slice(0, 10);
    const IMPORT_LABEL_ID = `trello-import-${today}`;

    const importData: ImportResult = {
      issues: [],
      labels: {
        [IMPORT_LABEL_ID]: { name: `imported-from-trello-${today}`, color: "#0079BF" },
      },
      users: {},
      statuses: {},
    };

    // Map card id => checklists so we can add them to the issues in the next step
    const checkLists: { [key: string]: TrelloChecklist[] } = {};
    for (const checklist of (data?.checklists ?? []) as TrelloChecklist[]) {
      if (!checkLists[checklist.idCard]) {
        checkLists[checklist.idCard] = [];
      }
      checkLists[checklist.idCard].push(checklist);
    }

    // Map card id => comments so we can add them to the issues in the next step
    const comments: { [key: string]: Comment[] } = {};
    for (const action of data.actions) {
      if (action.type !== "commentCard") {
        continue;
      }
      const {
        data: { text, card },
        memberCreator,
        date,
      } = action as TrelloCommentAction;

      // Handle comment creator does not exist in import
      if (!memberCreator) {
        continue;
      }

      importData.users[memberCreator.id] = { name: memberCreator.fullName, avatarUrl: memberCreator.avatarUrl };
      const importComment = { body: text, userId: memberCreator.id, createdAt: new Date(date) };
      if (card.id in comments) {
        comments[card.id].push(importComment);
      } else {
        comments[card.id] = [importComment];
      }
    }

    const trelloLists = data.lists as TrelloList[];

    // Group cards by list and reverse their order within each list
    const cardsByList = new Map<string, TrelloCard[]>();
    for (const card of data.cards as TrelloCard[]) {
      if (!cardsByList.has(card.idList)) {
        cardsByList.set(card.idList, []);
      }
      cardsByList.get(card.idList)!.push(card);
    }

    // Reverse cards within each list and flatten back to a single array
    const sortedCards: TrelloCard[] = [];
    for (const listId of Array.from(cardsByList.keys())) {
      const cards = cardsByList.get(listId) ?? [];
      sortedCards.push(...cards.reverse());
    }

    // Build a lookup map from the cache dir once — avoids per-attachment fs.existsSync calls
    const cacheDir = path.resolve(path.dirname(this.filePath), "attachments-cache");
    const cacheMap = new Map<string, string>(); // filename → full path
    if (this.trelloApiKey && this.trelloApiToken && fs.existsSync(cacheDir)) {
      for (const file of fs.readdirSync(cacheDir)) {
        cacheMap.set(file, path.join(cacheDir, file));
      }
      console.info(`  Loaded ${cacheMap.size} files from attachment cache\n`);
    }

    const totalCards = sortedCards.length;
    let cardCursor = 0;
    console.info(`  Parsing ${totalCards} cards...`);

    for (const card of sortedCards) {
      const url = card.shortUrl;
      const mdDesc = card.desc;
      const cardChecklists = checkLists[card.id] ?? [];
      let formattedChecklists = "";
      if (cardChecklists.length > 0) {
        formattedChecklists = cardChecklists
          .map(checklist =>
            checklist.checkItems
              .sort((item1, item2) => item1.pos - item2.pos)
              .map(item => `- [${item.state === "complete" ? "x" : " "}] ${item.name}`)
              .join("\n")
          )
          .join("\n\n---\n\n");
      }
      // Collect URLs already used as inline images in the card description so we
      // don't duplicate them in the Attachments section below.
      const inlineImageUrls = new Set<string>();
      for (const m of (mdDesc ?? "").matchAll(/!\[.*?\]\((https?:\/\/[^)]+)\)/g)) {
        inlineImageUrls.add(m[1]);
      }
      const formattedAttachments = card.attachments
        .filter(attachment => !inlineImageUrls.has(attachment.url))
        .map(attachment => `[${attachment.name}](${attachment.url})`)
        .join("\n");
      const cardList = trelloLists.find(list => list.id === card.idList);

      const description = `${mdDesc}${formattedChecklists && `\n\nChecklists:\n${formattedChecklists}`}${
        formattedAttachments && `\n\nAttachments:\n${formattedAttachments}`
      }\n\n[View original card in Trello](${url})`;
      const labels = [...(card.labels?.map(l => l.id) ?? []), IMPORT_LABEL_ID];

      if (this.discardArchivedCards && card.closed) {
        continue;
      }

      if (this.discardArchivedLists && cardList?.closed) {
        continue;
      }

      // Download attachments if Trello API credentials are available
      let attachments: IssueAttachment[] | undefined;
      if (this.trelloApiKey && this.trelloApiToken && card.attachments?.length > 0) {
        attachments = [];
        fs.mkdirSync(cacheDir, { recursive: true });
        let downloaded = 0;
        let fromCache = 0;
        for (const att of card.attachments) {
          try {
            const cacheFilename = `${card.id}_${att.id}_${att.name}`;
            const cachedPath = cacheMap.get(cacheFilename);

            let buffer: Buffer;
            if (cachedPath) {
              buffer = fs.readFileSync(cachedPath);
              fromCache++;
            } else {
              // Fetch attachment metadata to get the real download URL
              const metaRes = await fetch(
                `https://api.trello.com/1/cards/${card.id}/attachments/${att.id}?key=${this.trelloApiKey}&token=${this.trelloApiToken}`
              );
              if (!metaRes.ok) {
                continue;
              }
              const meta = (await metaRes.json()) as { url?: string; id?: string };
              if (!meta.url) {
                continue;
              }

              // Download binary with OAuth header
              const fileRes = await fetch(meta.url, {
                headers: {
                  Authorization: `OAuth oauth_consumer_key="${this.trelloApiKey}", oauth_token="${this.trelloApiToken}"`,
                },
              });
              if (!fileRes.ok) {
                continue;
              }

              const contentType = fileRes.headers.get("content-type") ?? "";
              buffer = Buffer.from(await fileRes.arrayBuffer());

              // Reject plain-text error bodies
              if (contentType.startsWith("text/") || contentType.includes("application/json")) {
                continue;
              }
              if (buffer.byteLength < 200 && /^[\x20-\x7E\s]+$/.test(buffer.toString())) {
                continue;
              }

              const newCachePath = path.join(cacheDir, cacheFilename);
              fs.writeFileSync(newCachePath, buffer);
              cacheMap.set(cacheFilename, newCachePath);
              downloaded++;
            }

            attachments.push({
              trelloUrl: att.url,
              name: att.name,
              data: buffer,
              mimeType: getMimeType(att.name),
            });
          } catch {
            // Skip failed attachments silently; import continues
          }
        }
        if (downloaded > 0 || fromCache > 0) {
          console.info(
            `  ↓ "${card.name}": ${downloaded} downloaded, ${fromCache} from cache (${attachments.length} total)`
          );
        }
      }

      importData.issues.push({
        title: card.name,
        description,
        url,
        labels,
        comments: comments[card.id],
        status: this.mapListsToStatuses ? cardList?.name : undefined,
        archived: card.closed || cardList?.closed || cardList?.name.toLowerCase() === "closed",
        attachments: attachments?.length ? attachments : undefined,
      });

      cardCursor++;
      if (cardCursor % 50 === 0 || cardCursor === totalCards) {
        console.info(`  [${cardCursor}/${totalCards}] cards parsed...`);
      }

      const allLabels =
        card.labels?.map(label => ({
          id: label.id,
          color: mapLabelColor(label.color),
          // Trello allows labels with no name and only a color value, but we must specify a name
          name: label.name || `Trello-${label.color}`,
        })) ?? [];

      for (const label of allLabels) {
        const { id, ...labelData } = label;
        importData.labels[id] = labelData;
      }
    }

    return importData;
  };

  // -- Private interface
  private filePath: string;
  private mapListsToStatuses: boolean;
  private discardArchivedCards: boolean;
  private discardArchivedLists: boolean;
  private trelloApiKey?: string;
  private trelloApiToken?: string;
}

// Maps Trello colors to Linear branded colors
const mapLabelColor = (color: TrelloLabelColor): string => {
  const colorMap = {
    green: "#0F783C",
    yellow: "#F2C94C",
    orange: "#DB6E1F",
    red: "#C52828",
    purple: "#5E6AD2",
    blue: "#0F7488",
    sky: "#26B5CE",
    lime: "#4CB782",
    pink: "#EB5757",
    black: "#ffffff", // black is the new white ¯\_(ツ)_/¯
  };
  return colorMap[color];
};
