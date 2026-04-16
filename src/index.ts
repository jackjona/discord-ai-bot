import { Hono } from "hono";
import {
  InteractionType,
  InteractionResponseType,
  verifyKey,
} from "discord-interactions";

// Discord Types
interface DiscordAttachment {
  id: string;
  filename: string;
  size: number;
  url: string;
  proxy_url: string;
  content_type: string;
}

interface CommandOption {
  name: string;
  type: number;
  value?: string;
  options?: CommandOption[];
}

interface ApplicationCommandData {
  id: string;
  name: string;
  type: number;
  options: CommandOption[];
  resolved?: {
    attachments?: Record<string, DiscordAttachment>;
  };
}

interface DiscordInteraction {
  id: string;
  application_id: string;
  type: InteractionType;
  token: string;
  data?: ApplicationCommandData;
}

// Gemini Types
interface GeminiTextPart {
  text: string;
}

interface GeminiInlineDataPart {
  inlineData: {
    data: string;
    mimeType: string;
  };
}

type GeminiPart = GeminiTextPart | GeminiInlineDataPart;

interface GeminiResponse {
  candidates?: {
    content?: {
      parts?: { text?: string }[];
    };
  }[];
}

// Get the secrets and api keys from the (local) .dev.vars file
type Bindings = {
  DISCORD_PUBLIC_KEY: string;
  GEMINI_API_KEY: string;
};

const app = new Hono<{ Bindings: Bindings }>();

app.post("/interactions", async (c) => {
  const signature = c.req.header("X-Signature-Ed25519");
  const timestamp = c.req.header("X-Signature-Timestamp");
  const rawBody = await c.req.text();

  const valid = verifyKey(
    rawBody,
    signature!,
    timestamp!,
    c.env.DISCORD_PUBLIC_KEY,
  );
  if (!valid) return c.text("Invalid signature", 401);

  const interaction = JSON.parse(rawBody) as DiscordInteraction;

  // Discord PING
  if (interaction.type === InteractionType.PING) {
    return c.json({ type: InteractionResponseType.PONG });
  }

 // /model (stateless) override
  if (
    interaction.type === InteractionType.APPLICATION_COMMAND &&
    interaction.data?.name === "model"
  ) {
    const model = interaction.data.options.find((o) => o.name === "name")
      ?.value as string;
    const message =
      (interaction.data.options.find((o) => o.name === "message")
        ?.value as string) ?? "";

    const reply = await callGemini(model, c.env.GEMINI_API_KEY, [
      { text: message },
    ]);

    return c.json({
      type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: reply },
    });
  }

  // /chat
  if (
    interaction.type === InteractionType.APPLICATION_COMMAND &&
    interaction.data?.name === "chat"
  ) {
    const userMessage = interaction.data.options[0].value as string;

    const attachments = interaction.data.resolved?.attachments ?? {};
    const hasAttachment = Object.keys(attachments).length > 0;

    const model = hasAttachment
      ? "gemini-2.5-pro" // vision-capable
      : "gemini-3-flash-preview"; // fast text model

    const parts: GeminiPart[] = [{ text: userMessage }];

    // Convert attachments to inlineData
    for (const id in attachments) {
      const file = attachments[id];
      const fileRes = await fetch(file.url);
      const bytes = await fileRes.arrayBuffer();
      const base64 = btoa(String.fromCharCode(...new Uint8Array(bytes)));

      parts.push({
        inlineData: {
          data: base64,
          mimeType: file.content_type,
        },
      });
    }

    const reply = await callGemini(model, c.env.GEMINI_API_KEY, parts);

    return c.json({
      type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: reply },
    });
  }

  return c.text("Unhandled interaction");
});

// Gemini API
async function callGemini(
  model: string,
  apiKey: string,
  parts: GeminiPart[],
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts }] }),
  });

  const data = (await res.json()) as GeminiResponse;
  return data.candidates?.[0]?.content?.parts?.[0]?.text || "No response";
}

export default app;
