const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const submitHandler = require("./api/submit");
const orderApprovalHandler = require("./api/index");
const webhookHandler = require("./api/telegram-webhook");

const publicDirectory = path.join(__dirname, "public");
const maxBodyBytes = 1024 * 1024;

function loadEnvFile(fileName) {
  const filePath = path.join(__dirname, fileName);
  if (!fs.existsSync(filePath)) return;

  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator < 1) continue;

    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

loadEnvFile(".env");

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    let bodyBytes = 0;
    let tooLarge = false;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      bodyBytes += Buffer.byteLength(chunk, "utf8");
      if (bodyBytes > maxBodyBytes) {
        tooLarge = true;
        return;
      }
      if (!tooLarge) body += chunk;
    });
    req.on("end", () => {
      if (tooLarge) {
        const error = new Error("Request body is too large.");
        error.statusCode = 413;
        reject(error);
        return;
      }
      try {
        resolve(body ? JSON.parse(body) : null);
      } catch {
        const error = new Error("Request body must be valid JSON.");
        error.statusCode = 400;
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function apiResponse(res) {
  return {
    setHeader(name, value) {
      res.setHeader(name, value);
    },
    send(value) {
      if (!res.hasHeader("Content-Type")) {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
      }
      res.end(value);
      return this;
    },
    status(code) {
      res.statusCode = code;
      return this;
    },
    json(value) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(value));
      return this;
    }
  };
}

async function handleApi(req, res, pathname) {
  const handler = pathname === "/api/submit"
    ? submitHandler
    : pathname === "/api/index"
      ? orderApprovalHandler
      : pathname === "/api/telegram-webhook"
        ? webhookHandler
        : null;
  if (!handler) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }

  if (req.method === "POST") {
    try {
      req.body = await readJsonBody(req);
    } catch (error) {
      res.writeHead(error.statusCode || 400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: error.message }));
      return;
    }
  }

  await handler(req, apiResponse(res));
  if (!res.writableEnded) {
    res.writeHead(204);
    res.end();
  }
}

async function serveStatic(req, res, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" });
    res.end("Method not allowed");
    return;
  }

  let relativePath;
  try {
    relativePath = decodeURIComponent(pathname).replace(/^\/+/, "") || "index.html";
  } catch {
    res.writeHead(400);
    res.end("Invalid path");
    return;
  }
  const filePath = path.resolve(publicDirectory, relativePath);
  if (filePath !== publicDirectory && !filePath.startsWith(publicDirectory + path.sep)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  let fileInfo;
  try {
    fileInfo = await fs.promises.stat(filePath);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  if (!fileInfo.isFile()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }

  res.writeHead(200, {
    "Content-Type": mimeTypes[path.extname(filePath).toLowerCase()] || "application/octet-stream",
    "Content-Length": fileInfo.size
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

const server = http.createServer(async (req, res) => {
  try {
    const requestUrl = new URL(req.url || "/", `http://${host}`);
    if (requestUrl.pathname.startsWith("/api/")) {
      await handleApi(req, res, requestUrl.pathname);
      return;
    }
    await serveStatic(req, res, requestUrl.pathname);
  } catch (error) {
    console.error("Request failed:", error);
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    if (!res.writableEnded) res.end("Internal server error");
  }
});

server.listen(port, host, () => {
  console.log(`Store app is available at http://${host}:${port}`);
  const missing = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"].filter((key) => !process.env[key]);
  if (missing.length) {
    console.warn(`Telegram submissions are disabled. Missing: ${missing.join(", ")}. Copy .env.example to .env.`);
  } else {
    console.log("Telegram submissions are configured.");
  }
  console.warn("Order approval status is kept in memory and can be lost when this process restarts.");
});