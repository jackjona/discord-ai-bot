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
  error?: { message: string };
}

// Get the secrets and api keys from the (local) .dev.vars file
type Bindings = {
  DISCORD_PUBLIC_KEY: string;
  GEMINI_API_KEY: string;
};
const DISCORD_MESSAGE_LIMIT = 2000; // Discord message character limit
const MAX_ATTACHMENT_SIZE = 25 * 1024 * 1024; // 25 MB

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
    const modelName = interaction.data.options.find((o) => o.name === "name")
      ?.value as string;
    const message =
      (interaction.data.options.find((o) => o.name === "message")
        ?.value as string) ?? "";

    // Defer immediately, the Gemini response can take time
    c.executionCtx.waitUntil(
      (async () => {
        try {
          const reply = await callGemini(modelName, c.env.GEMINI_API_KEY, [
            { text: message },
          ]);
          await sendFollowup(interaction, truncate(reply));
        } catch (err) {
          await sendFollowup(interaction, `Error: ${String(err)}`);
        }
      })(),
    );

    return c.json({
      type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
    });
  }

  // /chat
  if (
    interaction.type === InteractionType.APPLICATION_COMMAND &&
    interaction.data?.name === "chat"
  ) {
    const userMessage = interaction.data.options.find(
      (o) => o.name === "message",
    )?.value as string;

    const attachments = interaction.data.resolved?.attachments ?? {};
    const hasAttachment = Object.keys(attachments).length > 0;

    const modelName = hasAttachment
      ? "gemini-2.5-pro" // multimodal model
      : "gemini-3-flash-preview"; // fast text model

    // Defer immediately
    c.executionCtx.waitUntil(
      (async () => {
        try {
          const parts: GeminiPart[] = [{ text: userMessage }];

          for (const id in attachments) {
            const file = attachments[id];
            // Reject large files before downloading
            if (file.size > MAX_ATTACHMENT_SIZE) {
              await sendFollowup(
                interaction,
                `The file **${file.filename}** is too large (${(
                  file.size /
                  1024 /
                  1024
                ).toFixed(2)} MB).\n\n` +
                  `Please upload a smaller version (max **25 MB**).`,
              );
              return;
            }

            const fileRes = await fetch(file.url);
            const bytes = await fileRes.arrayBuffer();
            const base64 = arrayBufferToBase64(bytes);

            parts.push({
              inlineData: { data: base64, mimeType: file.content_type },
            });
          }

          const reply = await callGemini(
            modelName,
            c.env.GEMINI_API_KEY,
            parts,
          );
          await sendFollowup(interaction, truncate(reply));
        } catch (err) {
          await sendFollowup(interaction, `Error: ${String(err)}`);
        }
      })(),
    );

    return c.json({
      type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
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

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Gemini API error ${res.status}: ${text}`);
  }
  const data = (await res.json()) as GeminiResponse;
  if (data.error) {
    throw new Error(`Gemini error: ${data.error.message}`);
  }

  return data.candidates?.[0]?.content?.parts?.[0]?.text ?? "No response";
}

// Send message after the deferred response
async function sendFollowup(
  interaction: DiscordInteraction,
  content: string,
): Promise<void> {
  const url = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
}

// base64 encoding
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// Truncate large message
function truncate(text: string): string {
  if (text.length <= DISCORD_MESSAGE_LIMIT) return text;
  const suffix = "… *(truncated)*";
  return text.slice(0, DISCORD_MESSAGE_LIMIT - suffix.length) + suffix;
}

export default app;
