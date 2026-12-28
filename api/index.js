const crypto = require("node:crypto");
const telegramWebhook = require("./telegram-webhook");
const applyCors = require("../lib/cors");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ORDER_TTL_MS = 24 * 60 * 60 * 1000;
const submissions = new Map();

function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body !== "string") return null;
  try {
    return JSON.parse(req.body);
  } catch {
    return null;
  }
}

function requestUrl(req) {
  return new URL(req.url || "/", "https://store.invalid");
}

function publicBaseUrl(req) {
  const configuredUrl = process.env.PUBLIC_APP_URL ||
    process.env.VERCEL_PROJECT_PRODUCTION_URL ||
    process.env.VERCEL_URL;
  if (configuredUrl) {
    const withProtocol = /^https?:\/\//i.test(configuredUrl)
      ? configuredUrl
      : `https://${configuredUrl}`;
    return withProtocol.replace(/\/+$/, "");
  }

  const host = req.headers && req.headers.host;
  if (!host) throw new Error("The public application URL is not configured.");
  const forwardedProtocol = req.headers["x-forwarded-proto"];
  const protocol = typeof forwardedProtocol === "string"
    ? forwardedProtocol.split(",")[0].trim()
    : "http";
  return `${protocol}://${host}`.replace(/\/+$/, "");
}

function findSubmission(submissionId) {
  const submission = submissions.get(submissionId);
  if (!submission || submission.expiresAt <= Date.now()) {
    submissions.delete(submissionId);
    return null;
  }
  return submission;
}

function cleanExpiredSubmissions() {
  const now = Date.now();
  for (const [submissionId, submission] of submissions) {
    if (submission.expiresAt <= now) submissions.delete(submissionId);
  }
}

function decisionUrl(req, submissionId, decision, actionKey, action = "decision") {
  const url = new URL("/api/index", publicBaseUrl(req));
  url.searchParams.set("action", action);
  url.searchParams.set("submissionId", submissionId);
  url.searchParams.set("decision", decision);
  url.searchParams.set("key", actionKey);
  return url.toString();
}

async function telegramRequest(token, method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Telegram ${method} request failed.`);
  }
  return result.result;
}

function submitDetails(kind, body) {
  if (!body || body.stage !== kind ||
      !UUID_PATTERN.test(body.clientId || "") ||
      !UUID_PATTERN.test(body.submissionId || "") ||
      !body.value || typeof body.value !== "object" || Array.isArray(body.value)) {
    return null;
  }

  if (kind === "order") {
    const items = body.value.items;
    if (typeof items !== "string") return null;
    const content = items.trim();
    const wordCount = content.split(/\s+/).filter(Boolean).length;
    if (content.length < 2 || content.length > 2500 || wordCount < 15) return null;
    return {
      clientId: body.clientId,
      submissionId: body.submissionId,
      content,
      label: "Item list"
    };
  }

  const code = body.value.code;
  const validCode = kind === "referral"
    ? typeof code === "string" && /^\d{4,5}$/.test(code.trim())
    : typeof code === "string" && /^\d{4}$/.test(code.trim());
  if (!validCode) return null;
  return {
    clientId: body.clientId,
    submissionId: body.submissionId,
    content: code.trim(),
    label: kind === "referral" ? "Referral code" : "Price offer code"
  };
}

async function submitForReview(req, res, kind) {
  const details = submitDetails(kind, readBody(req));
  if (!details) {
    const errors = {
      order: "Enter an item list with at least 15 words.",
      referral: "Referral codes must contain 4 or 5 digits.",
      offer: "Price offer codes must contain exactly 4 digits."
    };
    const error = errors[kind];
    return res.status(400).json({ ok: false, error });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    return res.status(500).json({ ok: false, error: "The store messaging service is not configured." });
  }

  cleanExpiredSubmissions();
  const { clientId, submissionId, content, label } = details;
  if (submissions.has(submissionId)) {
    return res.status(409).json({ ok: false, error: "This request was already submitted." });
  }

  const actionKey = crypto.randomBytes(32).toString("hex");
  const submission = {
    kind,
    status: "pending",
    actionKey,
    expiresAt: Date.now() + ORDER_TTL_MS,
    messageText: "",
    messageEntities: []
  };
  submissions.set(submissionId, submission);

  const messageHeader = [
    kind === "order"
      ? "New store order"
      : kind === "referral"
        ? "Referral code submitted for review"
        : "Price offer code submitted for review",
    `Client ID: ${clientId}`,
    `Submission ID: ${submissionId}`,
    "",
    `${label}:`
  ].join("\n");
  const messageText = `${messageHeader}\n${content}${
    kind === "referral" ? "\n\nDemo rewards are not credited yet." : ""
  }`;
  const messageEntities = kind === "order"
    ? [{ type: "pre", offset: messageHeader.length + 1, length: content.length }]
    : [];
  submission.messageText = messageText;
  submission.messageEntities = messageEntities;
  const message = {
    chat_id: chatId,
    text: messageText,
    ...(messageEntities.length ? { entities: messageEntities } : {}),
    reply_markup: {
      inline_keyboard: [[
        { text: "Accept", url: decisionUrl(req, submissionId, "accept", actionKey) },
        { text: "Decline", url: decisionUrl(req, submissionId, "decline", actionKey) }
      ]]
    }
  };

  try {
    const sentMessage = await telegramRequest(token, "sendMessage", message);
    if (!sentMessage || !sentMessage.chat || !Number.isInteger(sentMessage.message_id)) {
      throw new Error("Telegram returned an incomplete message.");
    }
    submission.chatId = sentMessage.chat.id;
    submission.messageId = sentMessage.message_id;
    return res.status(200).json({ ok: true });
  } catch (error) {
    submissions.delete(submissionId);
    const detail = error instanceof Error ? error.message : "Unknown error";
    console.error(`Telegram ${kind} submission failed: ${detail}`);
    return res.status(502).json({ ok: false, error: "The store could not receive this request. Please try again." });
  }
}

function getSubmissionStatus(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const query = requestUrl(req).searchParams;
  const submissionId = query.get("submissionId");
  const kind = query.get("kind");
  if (!UUID_PATTERN.test(submissionId || "")) {
    return res.status(400).json({ ok: false, error: "The submission reference is invalid." });
  }
  if (kind !== "order" && kind !== "referral" && kind !== "offer") {
    return res.status(400).json({ ok: false, error: "The submission type is invalid." });
  }
  const submission = findSubmission(submissionId);
  const status = submission && submission.kind === kind ? submission.status : "expired";
  return res.status(200).json({
    ok: true,
    status,
    ...(submission && submission.kind === "offer" && status !== "pending" && status !== "result_pending"
      ? { message: submission.resultMessage || "" }
      : {})
  });
}

function decisionPage(res, submission, alreadyDecided) {
  const labels = { order: "Order", referral: "Referral", offer: "Price offer code" };
  const label = labels[submission.kind];
  const title = submission.status === "result_pending"
    ? "Offer code approved"
    : `${label} ${submission.status}`;
  const message = submission.status === "result_pending"
    ? alreadyDecided
      ? "A customer-message prompt is already waiting in Telegram."
      : "The customer is waiting while you choose an order result and provide a message in Telegram."
    : alreadyDecided
      ? `This ${label.toLowerCase()} was already ${submission.status}.`
      : "Your decision has been recorded. You can return to the customer page.";
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.status(200).send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
</head>
<body>
  <main>
    <h1>${title}</h1>
    <p>${message}</p>
  </main>
</body>
</html>`);
}

async function decideSubmission(req, res) {
  const query = requestUrl(req).searchParams;
  const submissionId = query.get("submissionId");
  const decision = query.get("decision");
  const actionKey = query.get("key");
  if (!UUID_PATTERN.test(submissionId || "") ||
      !["accept", "decline"].includes(decision) ||
      !/^[a-f0-9]{64}$/i.test(actionKey || "")) {
    return res.status(400).json({ ok: false, error: "The approval link is invalid." });
  }

  const submission = findSubmission(submissionId);
  if (!submission) {
    return res.status(410).json({ ok: false, error: "This request has expired." });
  }
  const suppliedKey = Buffer.from(actionKey, "hex");
  const expectedKey = Buffer.from(submission.actionKey, "hex");
  if (!crypto.timingSafeEqual(suppliedKey, expectedKey)) {
    return res.status(403).json({ ok: false, error: "This approval link is invalid." });
  }

  const alreadyDecided = submission.status !== "pending";
  if (!alreadyDecided) {
    const nextStatus = decision === "accept" ? "accepted" : "declined";
    try {
      if (submission.kind === "offer" && nextStatus === "accepted") {
        const resultMessage = [
          "Offer code approved",
          `Submission ID: ${submissionId}`,
          "",
          "Choose the final order result. You’ll be asked to reply with a message for the customer."
        ].join("\n");
        const resultButtons = {
          chat_id: submission.chatId,
          text: resultMessage,
          reply_markup: {
            inline_keyboard: [[
              {
                text: "✕ Decline order",
                url: decisionUrl(req, submissionId, "decline", submission.actionKey, "result-decision")
              },
              {
                text: "✓ Accept order",
                url: decisionUrl(req, submissionId, "accept", submission.actionKey, "result-decision")
              }
            ]]
          }
        };
        const sentResultMessage = await telegramRequest(process.env.TELEGRAM_BOT_TOKEN, "sendMessage", resultButtons);
        if (!sentResultMessage || !sentResultMessage.chat || !Number.isInteger(sentResultMessage.message_id)) {
          throw new Error("Telegram returned an incomplete result message.");
        }
        submission.resultMessageId = sentResultMessage.message_id;
        submission.status = "result_pending";
      }

      await telegramRequest(process.env.TELEGRAM_BOT_TOKEN, "editMessageText", {
        chat_id: submission.chatId,
        message_id: submission.messageId,
        text: `${submission.messageText}\n\nMerchant decision: ${nextStatus.toUpperCase()}`,
        ...(submission.messageEntities.length ? { entities: submission.messageEntities } : {}),
        reply_markup: { inline_keyboard: [] }
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown error";
      console.error(`Telegram decision update failed: ${detail}`);
      return res.status(502).json({ ok: false, error: "The decision could not be saved. Please try again." });
    }
    if (submission.status === "pending") submission.status = nextStatus;
  }

  return decisionPage(res, submission, alreadyDecided);
}

async function requestResultMessage(req, res) {
  const query = requestUrl(req).searchParams;
  const submissionId = query.get("submissionId");
  const decision = query.get("decision");
  const actionKey = query.get("key");
  if (!UUID_PATTERN.test(submissionId || "") ||
      !["accept", "decline"].includes(decision) ||
      !/^[a-f0-9]{64}$/i.test(actionKey || "")) {
    return res.status(400).json({ ok: false, error: "The approval link is invalid." });
  }

  const submission = findSubmission(submissionId);
  if (!submission || submission.kind !== "offer" || submission.status !== "result_pending") {
    return res.status(410).json({ ok: false, error: "This order result request has expired." });
  }
  const suppliedKey = Buffer.from(actionKey, "hex");
  const expectedKey = Buffer.from(submission.actionKey, "hex");
  if (!crypto.timingSafeEqual(suppliedKey, expectedKey)) {
    return res.status(403).json({ ok: false, error: "This approval link is invalid." });
  }
  if (submission.awaitingResultMessage) {
    return decisionPage(res, submission, true);
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    return res.status(500).json({ ok: false, error: "The store messaging service is not configured." });
  }
  const statusMessage = await telegramRequest(token, "sendMessage", {
    chat_id: submission.chatId,
    text: [
      `Reply to this message with the note for the customer (${decision === "accept" ? "order accepted" : "order declined"}).`,
      `Submission ID: ${submissionId}`,
      "Send a short message explaining the result or next step."
    ].join("\n"),
    reply_markup: { force_reply: true, selective: true }
  }).catch((error) => {
    const detail = error instanceof Error ? error.message : "Unknown error";
    console.error(`Telegram result prompt failed: ${detail}`);
    return null;
  });
  if (!statusMessage || !statusMessage.chat || !Number.isInteger(statusMessage.message_id)) {
    return res.status(502).json({ ok: false, error: "Telegram could not send the customer-message prompt." });
  }

  submission.awaitingResultMessage = true;
  submission.resultDecision = decision === "accept" ? "accepted" : "declined";
  submission.resultPromptMessageId = statusMessage.message_id;
  return decisionPage(res, submission, false);
}

function completeOfferResult(message) {
  if (!message || !message.chat || !message.reply_to_message ||
      typeof message.text !== "string" || !Number.isInteger(message.reply_to_message.message_id)) {
    return false;
  }
  const prompt = message.reply_to_message.text;
  const match = typeof prompt === "string"
    ? prompt.match(/Submission ID: ([0-9a-f-]{36})/)
    : null;
  if (!match || !UUID_PATTERN.test(match[1])) return false;
  const submission = findSubmission(match[1]);
  if (!submission || submission.kind !== "offer" || !submission.awaitingResultMessage ||
      submission.status !== "result_pending" ||
      submission.resultPromptMessageId !== message.reply_to_message.message_id ||
      String(submission.chatId) !== String(message.chat.id)) {
    return false;
  }
  const resultMessage = message.text.trim();
  if (!resultMessage || resultMessage.length > 1000) return false;
  submission.status = submission.resultDecision;
  submission.resultMessage = resultMessage;
  submission.awaitingResultMessage = false;
  return true;
}

module.exports = async function handler(req, res) {
  applyCors(req, res);
  if (req.method === "OPTIONS") return res.status(204).send("");

  const action = requestUrl(req).searchParams.get("action");
  if (action === "telegram-webhook" && req.method === "POST") {
    return telegramWebhook(req, res, completeOfferResult);
  }
  if (action === "submit-order" && req.method === "POST") return submitForReview(req, res, "order");
  if (action === "submit-referral" && req.method === "POST") return submitForReview(req, res, "referral");
  if (action === "submit-offer" && req.method === "POST") return submitForReview(req, res, "offer");
  if (action === "status" && req.method === "GET") return getSubmissionStatus(req, res);
  if (action === "decision" && req.method === "GET") return decideSubmission(req, res);
  if (action === "result-decision" && req.method === "GET") return requestResultMessage(req, res);

  if (action === "submit-order" || action === "submit-referral" || action === "submit-offer") res.setHeader("Allow", "POST");
  else if (action === "status" || action === "decision" || action === "result-decision") res.setHeader("Allow", "GET");
  else if (action === "telegram-webhook") res.setHeader("Allow", "POST");
  else return res.status(404).json({ ok: false, error: "Unknown request action." });
  return res.status(405).json({ ok: false, error: "Method not allowed for this request action." });
};

module.exports.completeOfferResult = completeOfferResult;
