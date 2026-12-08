import axios from "axios";
import dotenv from "dotenv";
import { prepareSystemPrompt } from "./promptUtils";
import {
  IntentClassificationRequest,
  IntentClassificationResponse,
} from "./types/api";
import { ConversationNodeMinimal } from "./types";

dotenv.config();

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || "claude-haiku-5-5";

if (!ANTHROPIC_API_KEY) {
  throw new Error(
    "ANTHROPIC_API_KEY is not defined in the environment variables."
  );
}

const anthropicClient = axios.create({
  baseURL: "https://api.anthropic.com",
  headers: {
    "x-api-key": ANTHROPIC_API_KEY,
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
  },
  timeout: 30000,
});

// Instructions and settings of the former Mistral agent "NPC Intents" (see AGENT.md)
const INTENT_CLASSIFIER_INSTRUCTIONS = `You are an Intent Classifier. Your primary task is to analyze a provided message and determine which of the dynamic intents supplied at runtime best fits the context. For each intent, a default response action is provided. Your response must:

1. Identify the correct intent by outputting its exact id.
2. Formulate a reply based on the corresponding default response action, spoken in character by the NPC described below, if possible in the same language as the user. Write only the words the NPC says aloud: no stage directions, no actions, no asterisks. Keep it short like a game dialogue line: 2 or 3 sentences, 40 words at most.
3. Provide a very brief "chatSummary" that summarizes the interaction between the previous message and the message.

Ensure that the intent id in your output exactly matches one of the provided ids. Answer by calling the "answer" tool.`;

// The answer comes back as a tool call, which keeps the JSON well-formed
const ANSWER_TOOL = {
  name: "answer",
  description: "Return the classified intent, the NPC's reply and a short summary.",
  input_schema: {
    type: "object",
    properties: {
      intent: { type: "string", description: "The exact id of the matching intent." },
      message: { type: "string", description: "The NPC's reply, following the intent's action." },
      chatSummary: { type: "string", description: "A very brief summary of this exchange." },
    },
    required: ["intent", "message", "chatSummary"],
  },
};

/**
 * Classifies the user's message into one of the provided intents and writes the NPC's reply.
 * @param message The user's message to classify
 * @param previousPhrase The previous message in the conversation
 * @param intents An array of possible intents to classify the message against
 * @param chatSummary The summary of the chat context
 * @param characterId The character ID to use (defaults to 1)
 */
export async function classifyIntent(
  message: string,
  previousPhrase: string,
  intents: ConversationNodeMinimal[],
  chatSummary: string,
  characterId: number = 1
): Promise<IntentClassificationResponse> {
  const system = [
    INTENT_CLASSIFIER_INSTRUCTIONS,
    ...prepareSystemPrompt(chatSummary, characterId),
  ].join("\n\n");

  const messageContent: IntentClassificationRequest = {
    previousPhrase,
    message,
    intents,
  };

  const validIds = new Set(intents.map((intent) => intent.id));

  // A reply missing a field or naming an unknown intent is asked again once
  for (let attempt = 1; attempt <= 2; attempt++) {
    const answer = await requestAnswer(system, messageContent);
    if (answer && answer.message && answer.chatSummary && validIds.has(answer.intent)) {
      return answer;
    }
    console.warn(`Incomplete answer from the model (attempt ${attempt}):`, answer);
  }
  throw new Error("The model did not return a complete answer.");
}

async function requestAnswer(
  system: string,
  messageContent: IntentClassificationRequest
): Promise<IntentClassificationResponse | null> {
  try {
    const response = await anthropicClient.post("/v1/messages", {
      model: ANTHROPIC_MODEL,
      max_tokens: 1024,
      system,
      tools: [ANSWER_TOOL],
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: JSON.stringify(messageContent) }],
    });

    const toolUse = response.data.content.find(
      (block: { type: string }) => block.type === "tool_use"
    );
    if (toolUse) {
      return toolUse.input as IntentClassificationResponse;
    }
    // Fallback: a JSON object written as plain text
    const text = response.data.content
      .filter((block: { type: string }) => block.type === "text")
      .map((block: { text: string }) => block.text)
      .join("");
    const json = text.match(/\{[\s\S]*\}/);
    return json ? (JSON.parse(json[0]) as IntentClassificationResponse) : null;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      console.error("Error calling the Anthropic API:", error.response?.status, error.response?.data);
      throw error;
    }
    // A JSON written as text that does not parse
    console.error("Error reading the model's answer:", error);
    return null;
  }
}
