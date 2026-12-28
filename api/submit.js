const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PHONE_PATTERN = /^\+[1-9]\d{6,14}$/;
const STAGES = new Set(["phone", "offer"]);
const applyCors = require("../lib/cors");

function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body !== "string") return null;
  try {
    return JSON.parse(req.body);
  } catch {
    return null;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validText(value, maxLength) {
  return typeof value === "string" && value.trim().length <= maxLength;
}

function telegramText(stage, value, clientId, submissionId) {
  const labels = {
    phone: "Contact number",
    offer: "Price offer code"
  };
  const content = stage === "phone"
    ? value.phone
    : value.code.trim() || "Not provided";
  return [
    "New store request",
    `Stage: ${labels[stage]}`,
    `Client ID: ${clientId}`,
    `Submission ID: ${submissionId}`,
    "",
    `${labels[stage]}:`,
    content
  ].join("\n");
}

async function telegramRequest(token, method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    const reason = typeof result.description === "string" ? result.description : "Request rejected.";
    throw new Error(`Telegram API returned HTTP ${response.status}: ${reason}`);
  }
  return result;
}

module.exports = async function handler(req, res) {
  applyCors(req, res);
  if (req.method === "OPTIONS") return res.status(204).send("");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "Use POST to submit a request." });
  }

  const body = readBody(req);
  if (isRecord(body) && (body.stage === "order" || body.stage === "referral")) {
    return res.status(400).json({ ok: false, error: "Submit this request through the review service." });
  }
  if (!isRecord(body) || !STAGES.has(body.stage) ||
      !UUID_PATTERN.test(body.clientId || "") || !UUID_PATTERN.test(body.submissionId || "") ||
      !isRecord(body.value)) {
    return res.status(400).json({ ok: false, error: "The submission is incomplete or invalid." });
  }

  const { stage, value, clientId, submissionId } = body;
  if (stage === "phone" && (typeof value.phone !== "string" || !PHONE_PATTERN.test(value.phone) || value.consent !== true)) {
    return res.status(400).json({ ok: false, error: "Enter a valid number and confirm consent to share it." });
  }
  if (stage === "offer" && !validText(value.code, 100)) {
    return res.status(400).json({ ok: false, error: "The code is invalid or too long." });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    return res.status(500).json({ ok: false, error: "The store messaging service is not configured." });
  }

  const message = {
    chat_id: chatId,
    text: telegramText(stage, value, clientId, submissionId)
  };
  if (stage === "offer") {
    message.reply_markup = {
      inline_keyboard: [[
        { text: "Accept", callback_data: `accept:${submissionId}` },
        { text: "Decline", callback_data: `decline:${submissionId}` }
      ]]
    };
  }

  try {
    await telegramRequest(token, "sendMessage", message);
    return res.status(200).json({ ok: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unknown error";
    console.error(`Telegram ${stage} submission failed: ${detail}`);
    return res.status(502).json({ ok: false, error: "The store could not receive your request. Please try again." });
  }
};
