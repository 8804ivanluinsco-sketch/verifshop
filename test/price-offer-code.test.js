const assert = require("node:assert/strict");
const test = require("node:test");
const reviewHandler = require("../api/index");

function createResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
    send(value) {
      this.body = value;
      return this;
    }
  };
}

function installFakes(t) {
  const keys = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_ADMIN_IDS", "TELEGRAM_WEBHOOK_SECRET", "VERCEL_PROJECT_PRODUCTION_URL", "VERCEL_URL", "PUBLIC_APP_URL"];
  const previousValues = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  process.env.TELEGRAM_CHAT_ID = "test-chat";
  process.env.TELEGRAM_ADMIN_IDS = "12345";
  process.env.TELEGRAM_WEBHOOK_SECRET = "test-webhook-secret";
  process.env.VERCEL_PROJECT_PRODUCTION_URL = "bestfoldermtn.vercel.app";
  process.env.VERCEL_URL = "bestfoldermtn-deployment.vercel.app";
  delete process.env.PUBLIC_APP_URL;

  const previousFetch = global.fetch;
  const messages = [];
  const edits = [];
  global.fetch = async (url, options) => {
    const method = String(url).slice(String(url).lastIndexOf("/") + 1);
    const payload = JSON.parse(options.body);
    if (method === "sendMessage") messages.push(payload);
    else if (method === "editMessageText") edits.push(payload);
    else throw new Error(`Unexpected Telegram method: ${method}`);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        result: method === "sendMessage"
          ? { message_id: messages.length, chat: { id: payload.chat_id } }
          : {}
      })
    };
  };

  t.after(() => {
    global.fetch = previousFetch;
    for (const [key, value] of previousValues) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  return { messages, edits };
}

async function submitOffer(code, suffix) {
  const response = createResponse();
  await reviewHandler({
    method: "POST",
    url: "/api/index?action=submit-offer",
    headers: { host: "bestfoldermtn.vercel.app" },
    body: {
      stage: "offer",
      clientId: "00000000-0000-4000-8000-000000000001",
      submissionId: `00000000-0000-4000-8000-0000000002${suffix}`,
      value: { code }
    }
  }, response);
  return response;
}

async function getOfferStatus(submissionId) {
  const response = createResponse();
  await reviewHandler({
    method: "GET",
    url: `/api/index?action=status&kind=offer&submissionId=${submissionId}`,
    headers: {}
  }, response);
  return response;
}

async function followDecisionButton(buttonUrl) {
  const url = new URL(buttonUrl);
  const response = createResponse();
  await reviewHandler({
    method: "GET",
    url: `${url.pathname}${url.search}`,
    headers: { host: url.host, "x-forwarded-proto": url.protocol.slice(0, -1) }
  }, response);
  return response;
}

async function submitTelegramReply(message, secret = "test-webhook-secret") {
  const response = createResponse();
  await reviewHandler({
    method: "POST",
    url: "/api/index?action=telegram-webhook",
    headers: { "x-telegram-bot-api-secret-token": secret },
    body: { message }
  }, response);
  return response;
}

test("receipt offer codes require four digits and Telegram decisions update status", async (t) => {
  const { messages, edits } = installFakes(t);
  const acceptedId = "00000000-0000-4000-8000-000000000201";
  assert.equal((await submitOffer("0426", "01")).statusCode, 200);

  const acceptedMessage = messages[0];
  assert.match(acceptedMessage.text, /Price offer code submitted for review/);
  assert.match(acceptedMessage.text, /Price offer code:\n0426/);
  const [acceptButton, declineButton] = acceptedMessage.reply_markup.inline_keyboard[0];
  assert.deepEqual([acceptButton.text, declineButton.text], ["Accept", "Decline"]);
  assert.equal((await getOfferStatus(acceptedId)).body.status, "pending");
  const acceptResult = await followDecisionButton(acceptButton.url);
  assert.equal(acceptResult.statusCode, 200);
  assert.match(acceptResult.body, /Offer code approved/);
  assert.equal((await getOfferStatus(acceptedId)).body.status, "result_pending");
  assert.match(edits[0].text, /Merchant decision: ACCEPTED/);

  const [declineOrderButton, acceptOrderButton] = messages[1].reply_markup.inline_keyboard[0];
  assert.deepEqual([declineOrderButton.text, acceptOrderButton.text], ["✕ Decline order", "✓ Accept order"]);
  assert.equal(new URL(acceptOrderButton.url).searchParams.get("action"), "result-decision");
  const acceptedPromptResult = await followDecisionButton(acceptOrderButton.url);
  assert.equal(acceptedPromptResult.statusCode, 200);
  assert.equal(messages[2].reply_markup.force_reply, true);
  const acceptedPrompt = messages[2];
  const acceptedReply = await submitTelegramReply({
    from: { id: 12345 },
    chat: { id: "test-chat" },
    text: "Please visit our store tomorrow to collect your order.",
    reply_to_message: { message_id: 3, text: acceptedPrompt.text }
  });
  assert.equal(acceptedReply.statusCode, 200);
  assert.equal((await getOfferStatus(acceptedId)).body.status, "accepted");
  assert.equal((await getOfferStatus(acceptedId)).body.message, "Please visit our store tomorrow to collect your order.");

  const declinedId = "00000000-0000-4000-8000-000000000202";
  assert.equal((await submitOffer("9183", "02")).statusCode, 200);
  const declinedButton = messages[4].reply_markup.inline_keyboard[0][1];
  const declineResult = await followDecisionButton(declinedButton.url);
  assert.equal(declineResult.statusCode, 200);
  assert.match(declineResult.body, /Price offer code declined/);
  assert.equal((await getOfferStatus(declinedId)).body.status, "declined");
  assert.match(edits[1].text, /Merchant decision: DECLINED/);

  const finalDeclinedId = "00000000-0000-4000-8000-000000000203";
  assert.equal((await submitOffer("3201", "03")).statusCode, 200);
  const finalOfferMessage = messages[5];
  const finalAcceptButton = finalOfferMessage.reply_markup.inline_keyboard[0][0];
  await followDecisionButton(finalAcceptButton.url);
  const finalDecisionButtons = messages[6].reply_markup.inline_keyboard[0];
  const finalDeclinePrompt = await followDecisionButton(finalDecisionButtons[0].url);
  assert.equal(finalDeclinePrompt.statusCode, 200);
  const declinePrompt = messages[7];
  await submitTelegramReply({
    from: { id: 12345 },
    chat: { id: "test-chat" },
    text: "We could not accept the order today. Please contact the store for assistance.",
    reply_to_message: { message_id: 8, text: declinePrompt.text }
  });
  const finalStatus = await getOfferStatus(finalDeclinedId);
  assert.equal(finalStatus.body.status, "declined");
  assert.match(finalStatus.body.message, /contact the store/);

  for (const [code, suffix] of [["123", "03"], ["12345", "04"], ["12a4", "05"]]) {
    assert.equal((await submitOffer(code, suffix)).statusCode, 400);
  }
  assert.equal(messages.length, 9);
});
