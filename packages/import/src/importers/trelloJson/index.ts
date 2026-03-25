import inquirer from "inquirer";
import type { Importer } from "../../types.ts";
import { TrelloJsonImporter } from "./TrelloJsonImporter.ts";

const BASE_PATH = process.cwd();

export const trelloJsonImport = async (): Promise<Importer> => {
  // Prompt for Trello API credentials only if not already set in environment
  const credentialQuestions = [];
  if (!process.env.TRELLO_API_KEY) {
    credentialQuestions.push({
      type: "input",
      name: "trelloApiKey",
      message: "Trello API key (https://trello.com/app-key):",
    });
  }
  if (!process.env.TRELLO_API_TOKEN) {
    credentialQuestions.push({
      type: "password",
      name: "trelloApiToken",
      message: "Trello API token:",
    });
  }
  if (!process.env.TRELLO_BOARD_ID) {
    credentialQuestions.push({
      type: "input",
      name: "trelloBoardId",
      message: "Trello board ID (from the board URL):",
    });
  }

  if (credentialQuestions.length > 0) {
    const credAnswers = await inquirer.prompt<{
      trelloApiKey?: string;
      trelloApiToken?: string;
      trelloBoardId?: string;
    }>(credentialQuestions);
    if (credAnswers.trelloApiKey) {
      process.env.TRELLO_API_KEY = credAnswers.trelloApiKey;
    }
    if (credAnswers.trelloApiToken) {
      process.env.TRELLO_API_TOKEN = credAnswers.trelloApiToken;
    }
    if (credAnswers.trelloBoardId) {
      process.env.TRELLO_BOARD_ID = credAnswers.trelloBoardId;
    }
  }

  const answers = await inquirer.prompt<TrelloImportAnswers>(questions);
  const trelloImporter = new TrelloJsonImporter(
    answers.trelloFilePath,
    answers.mapListsToStatuses,
    answers.discardArchivedCards,
    answers.discardArchivedLists,
    process.env.TRELLO_API_KEY,
    process.env.TRELLO_API_TOKEN
  );
  return trelloImporter;
};

interface TrelloImportAnswers {
  trelloFilePath: string;
  mapListsToStatuses: boolean;
  discardArchivedCards: boolean;
  discardArchivedLists: boolean;
}

const questions = [
  {
    basePath: BASE_PATH,
    type: "filePath",
    name: "trelloFilePath",
    message: "Select your exported JSON file of Trello cards",
  },
  {
    type: "confirm",
    name: "mapListsToStatuses",
    message: "Would you like to map Trello lists to statuses?",
    default: true,
  },
  {
    type: "confirm",
    name: "discardArchivedCards",
    message: "Would you like to discard the archived cards?",
    default: true,
  },
  {
    type: "confirm",
    name: "discardArchivedLists",
    message: "Would you like to discard the (possibly unarchived) cards within archived lists?",
    default: true,
  },
];
