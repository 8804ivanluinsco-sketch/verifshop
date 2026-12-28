const assert = require("node:assert/strict");
const test = require("node:test");
const reviewHandler = require("../api/index");
const submitHandler = require("../api/submit");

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
    send(value) {
      this.body = value;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    }
  };
}

test("shared API allows preflight only from configured app origins", async (t) => {
  const previousOrigins = process.env.CORS_ALLOWED_ORIGINS;
  process.env.CORS_ALLOWED_ORIGINS = "https://mtnmomverifafrica.vercel.app";
  t.after(() => {
    if (previousOrigins === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = previousOrigins;
  });

  for (const handler of [reviewHandler, submitHandler]) {
    const allowedResponse = createResponse();
    await handler({
      method: "OPTIONS",
      url: "/api/index",
      headers: { origin: "https://mtnmomverifafrica.vercel.app" }
    }, allowedResponse);
    assert.equal(allowedResponse.statusCode, 204);
    assert.equal(allowedResponse.headers["Access-Control-Allow-Origin"], "https://mtnmomverifafrica.vercel.app");
    assert.equal(allowedResponse.headers["Access-Control-Allow-Methods"], "GET, POST, OPTIONS");

    const deniedResponse = createResponse();
    await handler({
      method: "OPTIONS",
      url: "/api/index",
      headers: { origin: "https://unapproved.example" }
    }, deniedResponse);
    assert.equal(deniedResponse.statusCode, 204);
    assert.equal(deniedResponse.headers["Access-Control-Allow-Origin"], undefined);
  }
});
