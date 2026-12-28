const assert = require("node:assert/strict");
const test = require("node:test");
const orderApprovalHandler = require("../api/index");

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
  const keys = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "VERCEL_PROJECT_PRODUCTION_URL", "VERCEL_URL", "PUBLIC_APP_URL"];
  const previousValues = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  process.env.TELEGRAM_CHAT_ID = "test-chat";
  process.env.VERCEL_PROJECT_PRODUCTION_URL = "bestfoldermtn.vercel.app";
  process.env.VERCEL_URL = "bestfoldermtn-deployment.vercel.app";
  delete process.env.PUBLIC_APP_URL;

  const previousFetch = global.fetch;
  const telegramMessages = [];
  const telegramEdits = [];
  global.fetch = async (url, options) => {
    const method = String(url).slice(String(url).lastIndexOf("/") + 1);
    assert.ok(["sendMessage", "editMessageText"].includes(method));
    assert.equal(String(url), `https://api.telegram.org/bottest-token/${method}`);
    const payload = JSON.parse(options.body);
    if (method === "sendMessage") telegramMessages.push(payload);
    else telegramEdits.push(payload);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        result: method === "sendMessage"
          ? { message_id: telegramMessages.length, chat: { id: payload.chat_id } }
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

  return { telegramMessages, telegramEdits };
}

async function submitOrder(submissionId, items = "need rice flour soap bread eggs milk sugar salt tomatoes onions oil fruit water chicken") {
  const response = createResponse();
  await orderApprovalHandler({
    method: "POST",
    url: "/api/index?action=submit-order",
    headers: { host: "bestfoldermtn.vercel.app" },
    body: {
      stage: "order",
      clientId: "00000000-0000-4000-8000-000000000001",
      submissionId,
      value: { items }
    }
  }, response);
  return response;
}

async function getOrderStatus(submissionId) {
  const response = createResponse();
  await orderApprovalHandler({
    method: "GET",
    url: `/api/index?action=status&kind=order&submissionId=${submissionId}`,
    headers: {}
  }, response);
  return response;
}

async function followDecisionButton(buttonUrl, keyOverride) {
  const url = new URL(buttonUrl);
  if (keyOverride) url.searchParams.set("key", keyOverride);
  const response = createResponse();
  await orderApprovalHandler({
    method: "GET",
    url: `${url.pathname}${url.search}`,
    headers: { host: url.host, "x-forwarded-proto": url.protocol.slice(0, -1) }
  }, response);
  return response;
}

test("Telegram URL buttons control the customer's polled order status", async (t) => {
  const { telegramMessages, telegramEdits } = installFakes(t);
  const acceptedId = "00000000-0000-4000-8000-000000000011";
  const shortListId = "00000000-0000-4000-8000-000000000010";
  const shortList = "rice beans cooking oil soap bread eggs milk sugar salt tomatoes onions potatoes chicken";
  assert.equal((await submitOrder(shortListId, shortList)).statusCode, 400);
  assert.equal(telegramMessages.length, 0);

  const orderText = `${shortList}\n🥛`;
  assert.equal((await submitOrder(acceptedId, orderText)).statusCode, 200);

  const acceptedMessage = telegramMessages[0];
  const orderEntity = acceptedMessage.entities.find((entity) => entity.type === "pre");
  assert.ok(orderEntity);
  assert.equal(acceptedMessage.text.slice(orderEntity.offset, orderEntity.offset + orderEntity.length), orderText);
  assert.equal(orderEntity.length, orderText.length);
  assert.match(acceptedMessage.text, /rice beans cooking oil/);
  const [acceptButton, declineButton] = acceptedMessage.reply_markup.inline_keyboard[0];
  const acceptUrl = new URL(acceptButton.url);
  assert.equal(acceptButton.text, "Accept");
  assert.equal(acceptUrl.origin, "https://bestfoldermtn.vercel.app");
  assert.equal(acceptUrl.searchParams.get("action"), "decision");
  assert.equal(acceptUrl.searchParams.get("decision"), "accept");
  assert.equal(acceptUrl.searchParams.get("submissionId"), acceptedId);
  assert.equal(acceptUrl.searchParams.get("key").length, 64);
  assert.equal(declineButton.text, "Decline");
  assert.equal((await getOrderStatus(acceptedId)).body.status, "pending");

  const invalidDecision = await followDecisionButton(acceptButton.url, "0".repeat(64));
  assert.equal(invalidDecision.statusCode, 403);
  assert.equal((await getOrderStatus(acceptedId)).body.status, "pending");

  const acceptResult = await followDecisionButton(acceptButton.url);
  assert.equal(acceptResult.statusCode, 200);
  assert.match(acceptResult.body, /Order accepted/);
  assert.deepEqual(telegramEdits[0].entities, acceptedMessage.entities);
  const repeatedDecision = await followDecisionButton(declineButton.url);
  assert.equal(repeatedDecision.statusCode, 200);
  assert.match(repeatedDecision.body, /Order accepted/);
  assert.equal((await getOrderStatus(acceptedId)).body.status, "accepted");

  const declinedId = "00000000-0000-4000-8000-000000000012";
  assert.equal((await submitOrder(declinedId)).statusCode, 200);
  const declinedMessage = telegramMessages[1];
  const declinedButton = declinedMessage.reply_markup.inline_keyboard[0][1];
  assert.equal((await getOrderStatus(declinedId)).body.status, "pending");
  const declineResult = await followDecisionButton(declinedButton.url);
  assert.equal(declineResult.statusCode, 200);
  assert.match(declineResult.body, /Order declined/);
  assert.equal((await getOrderStatus(declinedId)).body.status, "declined");
});
