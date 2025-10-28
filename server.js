require("dotenv").config();
const express = require("express");
const fs = require("fs");
const qrcode = require("qrcode");
const { Client, LocalAuth } = require("whatsapp-web.js");

const app = express();
app.use(express.json());

// ---------- Config ----------
const PORT = process.env.PORT || 8080;
const DATA_ROOT = process.env.DATA_ROOT || "/mnt/data";
const AUTH_ROOT = ${DATA_ROOT}/.wwebjs_auth;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "change-me";

// Limit memory usage (useful when many bots)
if (!process.env.NODE_OPTIONS) {
  process.env.NODE_OPTIONS = "--max_old_space_size=256";
}

// ---------- Bot registry ----------
const bots = new Map(); // botId => { client, isReady, getQR, dataFile }
const ensureDir = (p) => fs.mkdirSync(p, { recursive: true });

ensureDir(DATA_ROOT);
ensureDir(AUTH_ROOT);

// ========================================================
//  createBot() — full restart-safe implementation
// ========================================================
async function createBot(botId) {
  if (bots.has(botId)) return bots.get(botId);

  const dataPath = ${AUTH_ROOT}/${botId};
  ensureDir(dataPath);

  const DATA_FILE = ${DATA_ROOT}/repliedNumbers_${botId}.json;
  let repliedNumbers = [];
  if (fs.existsSync(DATA_FILE)) {
    try {
      repliedNumbers = JSON.parse(fs.readFileSync(DATA_FILE));
    } catch (err) {
      console.error(❌ Failed to load replied numbers for ${botId}:, err);
    }
  }

  let latestQRCode = null;
  let readyFlag = false;
  let spawning = false;
  let restarting = false;

  const entry = {
    client: null,
    isReady: () => readyFlag,
    getQR: () => latestQRCode,
    dataFile: DATA_FILE,
    async restart(reason = "unknown") {
      if (restarting) return;
      restarting = true;
      console.log([${botId}] 🔁 Restart requested (${reason}));
      try {
        if (entry.client) {
          try {
            await entry.client.destroy();
          } catch (e) {
            console.warn([${botId}] destroy error:, e);
          }
          entry.client = null;
        }
      } finally {
        setTimeout(() => {
          spawnClient()
            .catch((e) => console.error([${botId}] spawn error, e))
            .finally(() => {
              restarting = false;
            });
        }, 3000);
      }
    },
  };

  async function spawnClient() {
    if (spawning) return;
    spawning = true;
    readyFlag = false;
    latestQRCode = null;

    const client = new Client({
      authStrategy: new LocalAuth({
        clientId: botId,
        dataPath: dataPath,
      }),
      takeoverOnConflict: true,
      takeoverTimeoutMs: 2000,
      restartOnAuthFail: true,
      puppeteer: {
        headless: true,
        executablePath:
          process.env.CHROMIUM_PATH,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          // "--disable-dev-shm-usage",
          "--disable-gpu",
          "--disable-extensions",
          "--no-first-run",
          "--no-zygote",
        ],
      },
    });

    // ---------- WhatsApp Events ----------

    client.on("qr", async (qr) => {
      latestQRCode = await qrcode.toDataURL(qr);
      readyFlag = false;
      console.log(✅ [${botId}] QR generated — scan from /bots/${botId});
    });

    client.on("authenticated", () => {
      console.log(🔐 [${botId}] Authenticated);
      readyFlag = true;
      latestQRCode = null;
    });

    client.on("ready", () => {
      console.log(🤖 [${botId}] WhatsApp bot is ready!);
      readyFlag = true;
    });

    client.on("auth_failure", (msg) => {
      console.log(❌ [${botId}] Auth failure: ${msg});
      readyFlag = false;
      entry.restart("auth_failure");
    });

    client.on("loading_screen", (percent, message) => {
      console.log(⏳ [${botId}] Loading ${percent}% - ${message});
    });

    client.on("disconnected", (reason) => {
      console.log(⚠ [${botId}] Disconnected: ${reason});
      readyFlag = false;
      entry.restart(disconnected:${reason});
    });

    // ---------- Message handler ----------
    client.on("message", async (msg) => {
      const sender = msg.from;
      if (sender.endsWith("@g.us")) {
        console.log(ℹ [${botId}] Group message from ${sender}, ignoring.);
        return;
      }
      console.log(💬 [${botId}] ${sender}: ${msg.body});
      // Business logic unchanged — just logging
    });

    entry.client = client;
    try {
      await client.initialize();
    } finally {
      spawning = false;
    }
  }

  await spawnClient();
  bots.set(botId, entry);
  return entry;
}

// ========================================================
//  Admin + public routes
// ========================================================

function requireAdmin(req, res, next) {
  const token = req.headers["x-admin-token"] || req.query.token;
  if (!token || token !== ADMIN_TOKEN) {
    return res.status(401).json({ ok: false, error: "unauthorized" });
  }
  next();
}

// ----- Public: bot status page -----
app.get("/bots/:botId", async (req, res) => {
  const { botId } = req.params;
  const bot = bots.get(botId);
  const isReady = bot?.isReady?.() || false;
  const latestQRCode = bot?.getQR?.() || null;

  const html = `
    <meta http-equiv="refresh" content="5">
    <style>
      body { font-family: Arial, sans-serif; text-align: center; padding-top: 50px; }
      img { width: 250px; margin-top: 20px; }
      .status { font-size: 1.2rem; margin-top: 10px; }
    </style>
    <h1>WhatsApp Bot: ${botId}</h1>
    ${
      !isReady && latestQRCode
        ? <div class="status">📱 Waiting for WhatsApp login...</div><img src="${latestQRCode}" alt="QR Code" />
        : isReady
        ? <div class="status">✅ Connected to WhatsApp successfully!</div>
        : <div class="status">⏳ Initializing or not created yet...</div>
    }
  `;
  res.send(html);
});

// ----- Public: home list -----
// app.get("/", (req, res) => {
//   const list = [...bots.keys()]
//     .map((id) => <li><a href="/bots/${id}">${id}</a></li>)
//     .join("");
//   res.send(`
//     <h1>WhatsApp Bot Manager</h1>
//     <p>Use <code>POST /bots</code> (admin) to spawn a new bot.</p>
//     <ul>${list || "<li>No bots yet.</li>"}</ul>
//   `);
// });
// ----- Public: home list -----
app.get("/", (req, res) => {
  const list = [...bots.entries()]
    .map(([id, bot]) => {
      const connected = bot.isReady && bot.isReady();
      const dot = connected ? "🟢" : "🔴";
      return <li>${dot} <a href="/bots/${id}">${id}</a></li>;
    })
    .join("");

  res.send(`
    <h1>WhatsApp Bot Manager</h1>
    <p>Use <code>POST /bots</code> (admin) to spawn a new bot.</p>
    <ul>${list || "<li>No bots yet.</li>"}</ul>
    <style>
      body { font-family: Arial, sans-serif; line-height: 1.6; padding: 20px; }
      li { list-style: none; margin-bottom: 6px; font-size: 1.1rem; }
      a { text-decoration: none; color: #0066cc; }
    </style>
  `);
});


// ----- Admin: spawn new bot -----
app.post("/bots", requireAdmin, async (req, res) => {
  try {
    const { botId } = req.body || {};
    if (!botId)
      return res.status(400).json({ ok: false, error: "botId required" });

    const existing = bots.get(botId);
    if (existing)
      return res.json({
        ok: true,
        alreadyExists: true,
        statusUrl: /bots/${botId},
      });

    await createBot(botId);
    res.json({ ok: true, statusUrl: /bots/${botId} });
  } catch (e) {
    console.error("Spawn error:", e);
    res.status(500).json({ ok: false, error: "spawn_failed" });
  }
});

// ----- Admin: list bots -----
app.get("/admin/bots", requireAdmin, (req, res) => {
  res.json({ ok: true, bots: [...bots.keys()] });
});

// ----- Admin: stop a bot -----
app.delete("/bots/:botId", requireAdmin, async (req, res) => {
  const { botId } = req.params;
  const bot = bots.get(botId);
  if (!bot) return res.status(404).json({ ok: false, error: "not_found" });
  try {
    await bot.client.destroy();
  } catch (e) {
    console.warn([${botId}] destroy error:, e);
  }
  bots.delete(botId);
  res.json({ ok: true });
});

// ----- Auto-spawn from BOT_IDS env (optional) -----
if (process.env.BOT_IDS) {
  const ids = process.env.BOT_IDS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  (async () => {
    for (const id of ids) {
      try {
        await createBot(id);
      } catch (e) {
        console.error(Boot spawn ${id} failed:, e);
      }
    }
  })();
}

// ----- Start Express -----
app.listen(PORT, "0.0.0.0", () => {
  console.log(🌐 Manager listening on :${PORT});
  console.log(🔐 Admin: use header X-ADMIN-TOKEN with your token);
});