
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");

const RESTART_DELAY = 5000;
const TCT_SERVER_PORT = process.env.TCT_SERVER_PORT || "3003";
const RAILWAY_PORT = process.env.PORT || "3000";

const binaryName = "tct-linux";
const programPath = path.join(__dirname, binaryName);

const DOWNLOAD_URL =
  `https://github.com/i-tct/tct/releases/latest/download/${binaryName}`;

const CONFIG_TEMPLATE_URL =
  "https://gist.githubusercontent.com/i-tct/1433de6fbe3a14f2178e5429b46c31c0/raw";

let child = null;
let restarting = false;
let shuttingDown = false;

function downloadFile(url, destination) {
  return new Promise((resolve, reject) => {
    https.get(url, (response) => {
      if ([301, 302, 307, 308].includes(response.statusCode)) {
        response.resume();
        return downloadFile(response.headers.location, destination)
          .then(resolve)
          .catch(reject);
      }

      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`Download failed: HTTP ${response.statusCode}`));
      }

      const file = fs.createWriteStream(destination);
      response.pipe(file);

      file.on("finish", () => {
        file.close(resolve);
      });

      file.on("error", reject);
    }).on("error", reject);
  });
}

async function downloadBinary() {
  if (fs.existsSync(programPath)) {
    if (fs.statSync(programPath).size > 100000) {
      fs.chmodSync(programPath, 0o755);
      return;
    }
    fs.unlinkSync(programPath);
  }

  console.log("Downloading TCT Linux binary...");
  await downloadFile(DOWNLOAD_URL, programPath);
  fs.chmodSync(programPath, 0o755);
  console.log("TCT binary downloaded successfully.");
}

async function generateConfig() {
  const candidates = ["TCTfile", "tctfile", "tctfile.yml", "config.yml"];
  let configFile = path.join(__dirname, "tctfile");
  let content = "";

  for (const name of candidates) {
    const candidate = path.join(__dirname, name);
    if (fs.existsSync(candidate)) {
      configFile = candidate;
      content = fs.readFileSync(candidate, "utf8");
      console.log(`Using config: ${name}`);
      break;
    }
  }

  if (!content) {
    console.log("Downloading default TCT configuration...");
    await downloadFile(CONFIG_TEMPLATE_URL, configFile);
    content = fs.readFileSync(configFile, "utf8");
  }

  let lines = content.split("\n");

  const legacyKeys = [
    "SESSION_ID",
    "PREFIX",
    "TIMEZONE",
    "OPENWEATHER_API_KEY",
    "MISTRAL_API_KEY"
  ];

  lines = lines.filter(line =>
    !legacyKeys.some(key =>
      new RegExp(`^${key}\\s*:`, "i").test(line)
    )
  );

  const botsIndex = lines.findIndex(line => /^BOTS\s*:/i.test(line));

  if (botsIndex !== -1) {
    let endIndex = botsIndex + 1;

    while (
      endIndex < lines.length &&
      (
        lines[endIndex].trim() === "" ||
        lines[endIndex].startsWith(" ") ||
        lines[endIndex].startsWith("-")
      )
    ) {
      endIndex++;
    }

    lines.splice(botsIndex, endIndex - botsIndex);
  }

  if (process.env.SESSION_ID) {
    lines.push("", "BOTS:");

    for (const session of process.env.SESSION_ID.split(",")) {
      const id = session.trim();
      if (!id) continue;

      lines.push(`  - SESSION_ID: "${id}"`);

      if (process.env.PREFIX)
        lines.push(`    PREFIX: "${process.env.PREFIX}"`);

      if (process.env.TIMEZONE)
        lines.push(`    TIMEZONE: "${process.env.TIMEZONE}"`);

      if (process.env.OPENWEATHER_API_KEY)
        lines.push(`    OPENWEATHER_API_KEY: "${process.env.OPENWEATHER_API_KEY}"`);

      if (process.env.MISTRAL_API_KEY)
        lines.push(`    MISTRAL_API_KEY: "${process.env.MISTRAL_API_KEY}"`);
    }
  }

  function setConfig(key, value) {
    if (!value) return;

    const escaped = String(value)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"');

    const entry = `${key}: "${escaped}"`;
    const regex = new RegExp(`^${key}\\s*:`, "i");
    const index = lines.findIndex(line => regex.test(line));

    if (index >= 0) {
      lines[index] = entry;
    } else {
      lines.push(entry);
    }
  }

  setConfig("POSTGRES_URL", process.env.POSTGRES_URL);
  setConfig("POSTGRES_SYNC_INTERVAL", process.env.POSTGRES_SYNC_INTERVAL);

  // TCT's internal dashboard port is separate from Railway's public port.
  setConfig("SERVER_PORT", TCT_SERVER_PORT);

  fs.writeFileSync(configFile, lines.join("\n"));
  console.log("TCT configuration generated.");
}

function startHealthServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      status: "online",
      service: "TCT WhatsApp Bot"
    }));
  });

  server.listen(Number(RAILWAY_PORT), "0.0.0.0", () => {
    console.log(`Railway health server listening on port ${RAILWAY_PORT}`);
  });

  server.on("error", error => {
    console.error("Health server error:", error.message);
    process.exit(1);
  });

  return server;
}

async function startBot() {
  if (shuttingDown || restarting) return;

  try {
    await generateConfig();

    console.log("Starting TCT engine...");

    child = spawn(programPath, [], {
      cwd: __dirname,
      stdio: "inherit",
      env: process.env
    });

    child.on("error", error => {
      console.error("TCT startup error:", error.message);
      scheduleRestart();
    });

    child.on("close", code => {
      console.log(`TCT process exited with code ${code}`);
      scheduleRestart();
    });

  } catch (error) {
    console.error("TCT startup failed:", error.message);
    scheduleRestart();
  }
}

function scheduleRestart() {
  if (shuttingDown || restarting) return;

  restarting = true;
  console.log(`Restarting TCT in ${RESTART_DELAY / 1000} seconds...`);

  setTimeout(async () => {
    restarting = false;
    await startBot();
  }, RESTART_DELAY);
}

async function main() {
  try {
    console.log("TCT Railway launcher starting...");
    await downloadBinary();
    startHealthServer();
    await startBot();
  } catch (error) {
    console.error("Launcher failed:", error.message);
    process.exit(1);
  }
}

function shutdown() {
  if (shuttingDown) return;

  shuttingDown = true;
  console.log("Shutting down TCT...");

  if (child) child.kill("SIGTERM");

  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

main();
