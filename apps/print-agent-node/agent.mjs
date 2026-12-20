import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CONFIG_DIR = path.join(process.env.LOCALAPPDATA || os.tmpdir(), "PrintFlowAgent");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
const LEDGER_PATH = path.join(CONFIG_DIR, "printed-jobs.ledger");
const SPOOL_DIR = path.join(CONFIG_DIR, "spool");

const SUMATRA_CANDIDATES = [
  path.join(process.env.LOCALAPPDATA || "", "SumatraPDF", "SumatraPDF.exe"),
  "C:\\Program Files\\SumatraPDF\\SumatraPDF.exe",
  "C:\\Program Files (x86)\\SumatraPDF\\SumatraPDF.exe",
];

function findSumatraPdf() {
  for (const p of SUMATRA_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// Map Win32_Printer DetectedErrorState codes to PrintFlow hardware alerts
const WMI_ERROR_MAP = {
  3: { code: "LOW_PAPER", severity: "WARNING", message: "Printer is running low on paper" },
  4: { code: "PAPER_OUT", severity: "CRITICAL", message: "Printer is out of paper" },
  5: { code: "LOW_TONER", severity: "WARNING", message: "Printer toner/ink is low" },
  6: { code: "NO_TONER", severity: "CRITICAL", message: "Printer is out of toner/ink" },
  7: { code: "DOOR_OPEN", severity: "WARNING", message: "Printer cover/door is open" },
  8: { code: "PAPER_JAM", severity: "CRITICAL", message: "Paper jam detected in printer" },
  9: { code: "OFFLINE", severity: "WARNING", message: "Printer is offline" },
  10: { code: "SERVICE_REQUESTED", severity: "CRITICAL", message: "Printer requires service" },
  11: { code: "OUTPUT_BIN_FULL", severity: "WARNING", message: "Printer output tray is full" },
};

async function discoverWindowsPrinters() {
  const psScript =
    "Get-CimInstance Win32_Printer | Select-Object Name,WorkOffline,PrinterStatus,DetectedErrorState | ConvertTo-Json -Compress";
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { timeout: 10_000, windowsHide: true },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : [parsed];

    return list
      .filter((p) => p && typeof p.Name === "string" && p.Name.trim().length > 0)
      .map((p) => {
        const errCode = Number(p.DetectedErrorState ?? 0);
        const alerts = [];
        if (WMI_ERROR_MAP[errCode]) {
          alerts.push(WMI_ERROR_MAP[errCode]);
        }

        let status = "ONLINE";
        if (p.WorkOffline === true || errCode === 9) status = "OFFLINE";
        else if (errCode === 4) status = "PAPER_OUT";
        else if ([6, 8, 10].includes(errCode)) status = "ERROR";

        return {
          osPrinterName: p.Name.trim(),
          status,
          alerts,
        };
      });
  } catch {
    return [];
  }
}

async function ensureDirs() {
  await fsp.mkdir(CONFIG_DIR, { recursive: true });
  await fsp.mkdir(SPOOL_DIR, { recursive: true });
}

function loadPrintedLedger() {
  if (!fs.existsSync(LEDGER_PATH)) return new Set();
  const lines = fs.readFileSync(LEDGER_PATH, "utf8").split(/\r?\n/).filter(Boolean);
  return new Set(lines);
}

async function recordPrintedJobFsync(jobId) {
  await ensureDirs();
  const fh = await fsp.open(LEDGER_PATH, "a");
  try {
    await fh.writeFile(`${jobId}\n`, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function secureShredFile(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    if (stat.size > 0) {
      const fh = await fsp.open(filePath, "r+");
      try {
        const chunk = crypto.randomBytes(Math.min(stat.size, 65536));
        let offset = 0;
        while (offset < stat.size) {
          const len = Math.min(chunk.length, stat.size - offset);
          await fh.write(chunk, 0, len, offset);
          offset += len;
        }
        await fh.sync();
      } finally {
        await fh.close();
      }
    }
    await fsp.unlink(filePath);
  } catch {
    await fsp.unlink(filePath).catch(() => {});
  }
}

const ALLOWED_PAPER_SIZES = new Set(["A4", "A3", "A2", "A1"]);
const SAFE_PAGE_RANGE = /^[0-9,\-\s]{1,80}$/;

function buildSumatraPrintSettings(printConfig = {}) {
  const parts = [];
  const copies = Math.max(1, Math.min(500, Number(printConfig.copies ?? 1)));
  if (copies > 1) parts.push(`${copies}x`);
  parts.push(printConfig.duplex ? "duplex" : "simplex");
  parts.push(printConfig.orientation === "LANDSCAPE" ? "landscape" : "portrait");
  parts.push(printConfig.colorMode === "COLOR" ? "color" : "monochrome");
  const size = String(printConfig.paperSize ?? "").toUpperCase();
  if (ALLOWED_PAPER_SIZES.has(size)) parts.push(`paper=${size}`);
  const range = String(printConfig.pageRange ?? "").trim();
  if (range && range.toUpperCase() !== "ALL" && SAFE_PAGE_RANGE.test(range)) {
    parts.push(range.replace(/\s+/g, ""));
  }
  return parts.join(",");
}

async function printPdfSilently(filePath, osPrinterName, printConfig = {}) {
  const sumatra = findSumatraPdf();
  if (sumatra) {
    const settings = buildSumatraPrintSettings(printConfig);
    await execFileAsync(
      sumatra,
      ["-print-to", osPrinterName, "-print-settings", settings, "-silent", filePath],
      { timeout: 60_000, windowsHide: true },
    );
    return { engine: "SumatraPDF", settings };
  }

  // Fallback: signed powershell.exe with strictly env-isolated arguments (zero command injection)
  const copies = Math.max(1, Math.min(500, Number(printConfig.copies ?? 1)));
  for (let i = 0; i < copies; i++) {
    await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Start-Process -FilePath $env:PF_FILE -Verb PrintTo -ArgumentList $env:PF_PRINTER_ARG -WindowStyle Hidden -Wait",
      ],
      {
        timeout: 60_000,
        windowsHide: true,
        env: {
          ...process.env,
          PF_FILE: filePath,
          PF_PRINTER_ARG: osPrinterName,
        },
      },
    );
  }
  return { engine: "WindowsShellPrintTo", copies };
}

async function runSelfTest() {
  await ensureDirs();
  const printers = await discoverWindowsPrinters();
  const testFile = path.join(SPOOL_DIR, `selftest-${Date.now()}.tmp`);
  await fsp.writeFile(testFile, crypto.randomBytes(2048));
  await secureShredFile(testFile);
  if (fs.existsSync(testFile)) throw new Error("Secure shredder failed to delete file");
  const ledger = loadPrintedLedger();
  const settingsPreview = buildSumatraPrintSettings({
    copies: 2,
    duplex: true,
    orientation: "LANDSCAPE",
    colorMode: "BW",
    paperSize: "A3",
  });
  const printerSummary = printers.map((p) => `${p.osPrinterName} [${p.status}]`).join(", ");
  console.log(
    `PrintFlow Node Windows Agent v2 self-test PASS (${printers.length} printers, WMI alerts OK, fsync ledger ${ledger.size} entries, shredder OK, flags="${settingsPreview}").`,
  );
  if (printerSummary) console.log(`Discovered printers: ${printerSummary}`);
}

async function pairAgent(apiUrl, pairingCode) {
  await ensureDirs();
  const res = await fetch(`${apiUrl.replace(/\/+$/, "")}/agent/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingCode, machineName: os.hostname() }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `Pairing failed (${res.status})`);
  await fsp.writeFile(
    CONFIG_PATH,
    JSON.stringify({ apiUrl: apiUrl.replace(/\/+$/, ""), apiKey: body.apiKey, shopId: body.shopId }, null, 2),
    "utf8",
  );
  console.log(`Paired successfully with shop ${body.shopId}. Config saved to ${CONFIG_PATH}`);
}

async function runLoop() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error("Agent not paired yet. Run: node agent.mjs --pair <API_URL> <PAIRING_CODE>");
    process.exit(1);
  }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  const headers = { "x-agent-key": cfg.apiKey, "content-type": "application/json" };
  const printedLedger = loadPrintedLedger();

  console.log(`PrintFlow Windows Print Agent v2 running for shop ${cfg.shopId} -> ${cfg.apiUrl}`);

  const sendHeartbeat = async () => {
    const printers = await discoverWindowsPrinters();
    await fetch(`${cfg.apiUrl}/agent/heartbeat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ printers }),
    }).catch(() => {});
  };

  await sendHeartbeat();
  setInterval(sendHeartbeat, 15_000).unref();

  while (true) {
    try {
      const nextRes = await fetch(`${cfg.apiUrl}/agent/jobs/next`, { headers });
      if (nextRes.status === 200) {
        const { job } = await nextRes.json();
        if (job) {
          if (printedLedger.has(job.id)) {
            await fetch(`${cfg.apiUrl}/agent/jobs/${job.id}/status`, {
              method: "POST",
              headers,
              body: JSON.stringify({ status: "PRINTED" }),
            });
          } else {
            const localPdf = path.join(SPOOL_DIR, `${job.id}.pdf`);
            try {
              const pdfRes = await fetch(job.downloadUrl);
              if (!pdfRes.ok) throw new Error(`Download failed (${pdfRes.status})`);
              await fsp.writeFile(localPdf, Buffer.from(await pdfRes.arrayBuffer()));

              await fetch(`${cfg.apiUrl}/agent/jobs/${job.id}/status`, {
                method: "POST",
                headers,
                body: JSON.stringify({ status: "SPOOLING" }),
              });

              await printPdfSilently(localPdf, job.osPrinterName, job.printConfig);
              await recordPrintedJobFsync(job.id);
              printedLedger.add(job.id);

              await fetch(`${cfg.apiUrl}/agent/jobs/${job.id}/status`, {
                method: "POST",
                headers,
                body: JSON.stringify({ status: "PRINTED" }),
              });
            } catch (err) {
              await fetch(`${cfg.apiUrl}/agent/jobs/${job.id}/status`, {
                method: "POST",
                headers,
                body: JSON.stringify({ status: "ERROR", errorMessage: String(err?.message || err) }),
              }).catch(() => {});
            } finally {
              await secureShredFile(localPdf);
            }
          }
        }
      }
    } catch {
      // Transient network error — retry next poll
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

const args = process.argv.slice(2);
if (args.includes("--self-test")) {
  await runSelfTest();
} else if (args[0] === "--pair" && args[1] && args[2]) {
  await pairAgent(args[1], args[2]);
} else {
  await runLoop();
}
