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

async function submitReferral(code, suffix) {
  const response = createResponse();
  await orderApprovalHandler({
    method: "POST",
    url: "/api/index?action=submit-referral",
    headers: { host: "bestfoldermtn.vercel.app" },
    body: {
      stage: "referral",
      clientId: "00000000-0000-4000-8000-000000000001",
      submissionId: `00000000-0000-4000-8000-0000000001${suffix}`,
      value: { code }
    }
  }, response);
  return response;
}

async function followDecisionButton(buttonUrl) {
  const url = new URL(buttonUrl);
  const response = createResponse();
  await orderApprovalHandler({
    method: "GET",
    url: `${url.pathname}${url.search}`,
    headers: { host: url.host, "x-forwarded-proto": url.protocol.slice(0, -1) }
  }, response);
  return response;
}

async function getReferralStatus(submissionId) {
  const response = createResponse();
  await orderApprovalHandler({
    method: "GET",
    url: `/api/index?action=status&kind=referral&submissionId=${submissionId}`,
    headers: {}
  }, response);
  return response;
}

test("referral submissions accept only 4- or 5-digit codes and send review buttons", async (t) => {
  const { messages, edits } = installFakes(t);

  for (const [code, suffix] of [["1234", "01"], ["12345", "02"]]) {
    const response = await submitReferral(code, suffix);
    assert.equal(response.statusCode, 200);
    assert.match(messages.at(-1).text, new RegExp(`Referral code:\\n${code}`));
    const [acceptButton, declineButton] = messages.at(-1).reply_markup.inline_keyboard[0];
    assert.deepEqual([acceptButton.text, declineButton.text], ["Accept", "Decline"]);
    assert.equal(new URL(acceptButton.url).searchParams.get("action"), "decision");
    assert.equal((await getReferralStatus(`00000000-0000-4000-8000-0000000001${suffix}`)).body.status, "pending");
    const decision = await followDecisionButton(acceptButton.url);
    assert.equal(decision.statusCode, 200);
    assert.match(decision.body, /Referral accepted/);
    assert.equal((await getReferralStatus(`00000000-0000-4000-8000-0000000001${suffix}`)).body.status, "accepted");
    assert.match(edits.at(-1).text, /Merchant decision: ACCEPTED/);
    assert.deepEqual(edits.at(-1).reply_markup.inline_keyboard, []);
  }

  const declinedId = "00000000-0000-4000-8000-000000000106";
  assert.equal((await submitReferral("6789", "06")).statusCode, 200);
  const declinedMessage = messages.at(-1);
  const declinedButton = declinedMessage.reply_markup.inline_keyboard[0][1];
  assert.equal((await getReferralStatus(declinedId)).body.status, "pending");
  const declineResult = await followDecisionButton(declinedButton.url);
  assert.equal(declineResult.statusCode, 200);
  assert.match(declineResult.body, /Referral declined/);
  assert.equal((await getReferralStatus(declinedId)).body.status, "declined");

  for (const [code, suffix] of [["123", "03"], ["123456", "04"], ["12a4", "05"]]) {
    const response = await submitReferral(code, suffix);
    assert.equal(response.statusCode, 400);
  }
  assert.equal(messages.length, 3);
});
