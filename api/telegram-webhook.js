const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body !== "string") return null;
  try {
    return JSON.parse(req.body);
  } catch {
    return null;
  }
}

function sameSecret(actual, expected) {
  if (typeof actual !== "string" || !expected || actual.length !== expected.length) return false;
  let mismatch = 0;
  for (let index = 0; index < actual.length; index += 1) {
    mismatch |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return mismatch === 0;
}

async function telegramRequest(token, method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error("Telegram request failed.");
  }
  return result;
}

module.exports = async function handler(req, res, completeOfferResult) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ ok: false, error: "Use POST for Telegram callbacks." });
  }

  if (!sameSecret(req.headers["x-telegram-bot-api-secret-token"], process.env.TELEGRAM_WEBHOOK_SECRET)) {
    return res.status(401).json({ ok: false, error: "Unauthorized webhook request." });
  }

  const body = readBody(req);
  const message = body && body.message;
  const query = body && body.callback_query;
  const callbackData = query && typeof query.data === "string"
    ? query.data.match(/^(accept|decline):([0-9a-f-]+)$/i)
    : null;
  const allowedAdmins = (process.env.TELEGRAM_ADMIN_IDS || "").split(",").map((id) => id.trim()).filter(Boolean);
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const completeResult = completeOfferResult || require("./index").completeOfferResult;

  if (token && message && message.reply_to_message && message.chat && message.from &&
      allowedAdmins.includes(String(message.from.id)) &&
      typeof message.reply_to_message.text === "string" &&
      /Submission ID: [0-9a-f-]{36}/i.test(message.reply_to_message.text)) {
    if (typeof message.text !== "string" || !message.text.trim() || message.text.trim().length > 1000) {
      try {
        await telegramRequest(token, "sendMessage", {
          chat_id: message.chat.id,
          reply_to_message_id: message.reply_to_message.message_id,
          text: "Please reply with a customer message of 1 to 1000 characters."
        });
        return res.status(200).json({ ok: true });
      } catch {
        return res.status(502).json({ ok: false, error: "Telegram could not explain the message error." });
      }
    }

    if (completeResult(message)) {
      try {
        await telegramRequest(token, "sendMessage", {
          chat_id: message.chat.id,
          reply_to_message_id: message.reply_to_message.message_id,
          text: "The customer-facing order result has been saved."
        });
        return res.status(200).json({ ok: true });
      } catch {
        return res.status(502).json({ ok: false, error: "Telegram could not confirm the saved result." });
      }
    }
    return res.status(200).json({ ok: true });
  }

  if (!query || typeof query.id !== "string" || !callbackData || !UUID_PATTERN.test(callbackData[2]) ||
      !query.from || !query.message || !query.message.chat ||
      !Number.isInteger(query.message.message_id) || typeof query.message.text !== "string" || !token) {
    return res.status(200).json({ ok: true });
  }

  if (!allowedAdmins.includes(String(query.from.id))) {
    try {
      await telegramRequest(token, "answerCallbackQuery", {
        callback_query_id: query.id,
        text: "You are not authorized to review this request.",
        show_alert: true
      });
      return res.status(200).json({ ok: true });
    } catch {
      return res.status(502).json({ ok: false, error: "Telegram could not acknowledge the callback." });
    }
  }

  const decision = callbackData[1] === "accept" ? "ACCEPTED" : "DECLINED";

  try {
    const messageText = query.message.text.replace(/\n\nMerchant decision: (?:ACCEPTED|DECLINED)$/, "");
    await telegramRequest(token, "editMessageText", {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
      text: `${messageText}\n\nMerchant decision: ${decision}`,
      reply_markup: { inline_keyboard: [] }
    });
    await telegramRequest(token, "answerCallbackQuery", {
      callback_query_id: query.id,
      text: `Request ${decision.toLowerCase()}.`
    });
    return res.status(200).json({ ok: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unknown error";
    console.error(`Telegram request update failed: ${detail}`);
    return res.status(502).json({ ok: false, error: "Telegram could not update the request." });
  }
};
