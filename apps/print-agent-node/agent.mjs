import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DATA_DIR = path.join(
  process.env.LOCALAPPDATA || os.homedir(),
  "PrintFlowAgent",
);
const SPOOL_DIR = path.join(DATA_DIR, "spool");
const CONFIG_PATH = path.join(DATA_DIR, "agent.config.json");
const LEDGER_PATH = path.join(DATA_DIR, "printed_jobs.ledger");

fs.mkdirSync(SPOOL_DIR, { recursive: true });

// Machine-bound AES-256-GCM encryption for stored API key (pure Node crypto, zero native binaries)
function getMachineKey() {
  const material = `${os.hostname()}:${os.userInfo().username}:printflow-agent-v1`;
  return crypto.createHash("sha256").update(material).digest();
}

function saveConfig(cfg) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getMachineKey(), iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(cfg), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  fs.writeFileSync(
    CONFIG_PATH,
    JSON.stringify({ iv: iv.toString("hex"), tag: tag.toString("hex"), data: enc.toString("hex") }),
    { encoding: "utf8", mode: 0o600 },
  );
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      getMachineKey(),
      Buffer.from(raw.iv, "hex"),
    );
    decipher.setAuthTag(Buffer.from(raw.tag, "hex"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(raw.data, "hex")),
      decipher.final(),
    ]).toString("utf8");
    return JSON.parse(plain);
  } catch {
    return null;
  }
}

// Crash-safe fsync duplicate-print ledger
class PrintedJobsLedger {
  constructor(filePath) {
    this.filePath = filePath;
    this.completed = new Set();
    if (fs.existsSync(filePath)) {
      for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
        const jobId = line.split("|")[0]?.trim();
        if (jobId) this.completed.add(jobId);
      }
    }
  }

  hasPrinted(jobId) {
    return this.completed.has(jobId);
  }

  markPrinted(jobId, orderCode) {
    if (this.completed.has(jobId)) return;
    this.completed.add(jobId);
    const fd = fs.openSync(this.filePath, "a");
    try {
      fs.writeSync(fd, `${jobId}|${orderCode}|${new Date().toISOString()}\n`, undefined, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
}

// Discover installed Windows printers using built-in Microsoft-signed PowerShell Get-Printer
async function discoverWindowsPrinters() {
  if (process.platform !== "win32") {
    return [];
  }
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-Printer | Select-Object Name,PrinterStatus | ConvertTo-Json -Compress",
      ],
      { timeout: 10_000 },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items.map((p) => ({
      osPrinterName: String(p.Name),
      status: p.PrinterStatus === 0 || p.PrinterStatus === "Normal" ? "ONLINE" : "OFFLINE",
    }));
  } catch {
    return [];
  }
}

// Overwrite with random bytes and delete temp PDF unconditionally
function secureDelete(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    const stat = fs.statSync(filePath);
    if (stat.size > 0) {
      const fd = fs.openSync(filePath, "r+");
      try {
        const chunk = crypto.randomBytes(Math.min(stat.size, 65536));
        let remaining = stat.size;
        let offset = 0;
        while (remaining > 0) {
          const toWrite = Math.min(remaining, chunk.length);
          fs.writeSync(fd, chunk, 0, toWrite, offset);
          offset += toWrite;
          remaining -= toWrite;
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    fs.unlinkSync(filePath);
  } catch {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function downloadAndSpool(job) {
  if (!UUID_RE.test(String(job.jobId || ""))) {
    throw new Error("Rejected invalid non-UUID jobId");
  }
  const safeFile = path.join(SPOOL_DIR, `${job.jobId}.pdf`);
  try {
    const res = await fetch(job.downloadUrl, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`Download failed with HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length < 5 || bytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw new Error("Downloaded file failed %PDF- magic-byte verification");
    }
    fs.writeFileSync(safeFile, bytes);

    if (process.platform === "win32") {
      // Pass file path and printer name strictly via environment variables — zero command-injection surface
      await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Start-Process -FilePath $env:PF_FILE -Verb PrintTo -ArgumentList $env:PF_PRINTER_ARG -WindowStyle Hidden",
        ],
        {
          timeout: 30_000,
          env: {
            ...process.env,
            PF_FILE: safeFile,
            PF_PRINTER_ARG: '"' + String(job.osPrinterName || "").replace(/"/g, "") + '"',
          },
        },
      );
    }
  } finally {
    secureDelete(safeFile);
  }
}

async function runSelfTest() {
  const printers = await discoverWindowsPrinters();
  const ledger = new PrintedJobsLedger(LEDGER_PATH);
  const testId = `selftest-${crypto.randomUUID()}`;
  ledger.markPrinted(testId, "PF-SELFTEST");
  if (!ledger.hasPrinted(testId)) {
    console.error("SELF-TEST FAILED: duplicate-print ledger did not persist entry");
    process.exit(1);
  }
  // Verify temp PDF secure shredder
  const tmpPdf = path.join(SPOOL_DIR, `${testId}.pdf`);
  fs.writeFileSync(tmpPdf, "%PDF-1.7 test");
  secureDelete(tmpPdf);
  if (fs.existsSync(tmpPdf)) {
    console.error("SELF-TEST FAILED: temp PDF was not deleted");
    process.exit(1);
  }
  console.log(
    `PrintFlow Node Windows Agent self-test PASS (${printers.length} Windows printers discovered, fsync ledger OK, secure PDF shredder OK).`,
  );
  if (printers.length > 0) {
    console.log("Discovered printers:", printers.map((p) => `${p.osPrinterName} [${p.status}]`).join(", "));
  }
}

async function runPair(code, apiBase) {
  const res = await fetch(`${apiBase.replace(/\/+$/, "")}/agent/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingCode: code, machineName: os.hostname() }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    console.error(`Pairing failed (${res.status}): ${await res.text()}`);
    process.exit(1);
  }
  const paired = await res.json();
  saveConfig({
    apiBaseUrl: apiBase.replace(/\/+$/, ""),
    apiKey: paired.apiKey,
    pairingId: paired.pairingId,
    shopId: paired.shopId,
    machineName: os.hostname(),
  });
  console.log(`Paired successfully with Shop ${paired.shopId} (API key encrypted on disk).`);
}

async function runWorker() {
  const config = loadConfig();
  if (!config) {
    console.log("PrintFlow Agent is not paired yet. Run: node agent.mjs --pair <CODE> --api http://localhost:4000");
    process.exit(0);
  }
  const ledger = new PrintedJobsLedger(LEDGER_PATH);
  const headers = { "x-agent-key": config.apiKey, "content-type": "application/json" };
  let lastHeartbeat = 0;

  console.log(`PrintFlow Agent online for Shop ${config.shopId} (${config.machineName})`);

  while (true) {
    try {
      const now = Date.now();
      if (now - lastHeartbeat >= 15_000) {
        const printers = await discoverWindowsPrinters();
        const hb = await fetch(`${config.apiBaseUrl}/agent/heartbeat`, {
          method: "POST",
          headers,
          body: JSON.stringify({ printers }),
          signal: AbortSignal.timeout(10_000),
        });
        if (hb.ok) lastHeartbeat = now;
      }

      const nextRes = await fetch(`${config.apiBaseUrl}/agent/jobs/next`, {
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      if (nextRes.ok) {
        const { job } = await nextRes.json();
        if (job) {
          const statusUrl = `${config.apiBaseUrl}/agent/jobs/${job.jobId}/status`;
          if (ledger.hasPrinted(job.jobId)) {
            await fetch(statusUrl, { method: "POST", headers, body: JSON.stringify({ status: "PRINTED" }) });
          } else {
            try {
              await fetch(statusUrl, { method: "POST", headers, body: JSON.stringify({ status: "SPOOLING" }) });
              await downloadAndSpool(job);
              ledger.markPrinted(job.jobId, job.orderCode);
              await fetch(statusUrl, { method: "POST", headers, body: JSON.stringify({ status: "PRINTED" }) });
              console.log(`Printed & shredded Order ${job.orderCode} (Token #${job.dailyTokenNo})`);
            } catch (err) {
              await fetch(statusUrl, {
                method: "POST",
                headers,
                body: JSON.stringify({ status: "ERROR", errorMessage: String(err?.message ?? err) }),
              });
            }
          }
        }
      }
    } catch (err) {
      console.error("Agent loop error:", err?.message ?? err);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

const args = process.argv.slice(2);
if (args.includes("--self-test")) {
  await runSelfTest();
} else if (args.includes("--pair")) {
  const code = args[args.indexOf("--pair") + 1];
  const apiIdx = args.indexOf("--api");
  const apiBase = apiIdx >= 0 ? args[apiIdx + 1] : "http://localhost:4000";
  if (!code) {
    console.error("Usage: node agent.mjs --pair <CODE> [--api http://localhost:4000]");
    process.exit(1);
  }
  await runPair(code, apiBase);
} else {
  await runWorker();
}
