using System.Diagnostics;
using System.Drawing.Printing;
using System.Security.Cryptography;
using PrintFlow.Agent.Models;

namespace PrintFlow.Agent.Services;

/// <summary>
/// Discovers installed Windows printers, spools verified PDFs silently, and
/// unconditionally shreds & deletes temporary PDF files immediately after spooling.
/// </summary>
public sealed class WindowsSpoolerService
{
    private readonly string _spoolDir;
    private readonly HttpClient _http;

    public WindowsSpoolerService(HttpClient http)
    {
        _http = http;
        _spoolDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "PrintFlowAgent",
            "spool"
        );
        Directory.CreateDirectory(_spoolDir);
    }

    public List<HeartbeatPrinter> DiscoverPrinters()
    {
        var list = new List<HeartbeatPrinter>();
        foreach (string printerName in PrinterSettings.InstalledPrinters)
        {
            var settings = new PrinterSettings { PrinterName = printerName };
            list.Add(new HeartbeatPrinter(
                OsPrinterName: printerName,
                Status: settings.IsValid ? "ONLINE" : "OFFLINE"
            ));
        }
        return list;
    }

    public async Task DownloadAndSpoolAsync(PrintJobPayload job, CancellationToken ct)
    {
        var safeFile = Path.Combine(_spoolDir, $"{job.JobId}.pdf");
        try
        {
            using var resp = await _http.GetAsync(job.DownloadUrl, ct);
            resp.EnsureSuccessStatusCode();
            var pdfBytes = await resp.Content.ReadAsByteArrayAsync(ct);

            // Verify PDF magic header before touching Windows Spooler
            if (pdfBytes.Length < 5 || pdfBytes[0] != (byte)'%' || pdfBytes[1] != (byte)'P' ||
                pdfBytes[2] != (byte)'D' || pdfBytes[3] != (byte)'F' || pdfBytes[4] != (byte)'-')
            {
                throw new InvalidOperationException("Downloaded payload failed %PDF- magic-byte verification");
            }

            await File.WriteAllBytesAsync(safeFile, pdfBytes, ct);

            // Prefer bundled SumatraPDF.exe for 100% silent duplex/color/range spooling when present;
            // otherwise fall back to Windows PrintTo shell verb.
            var sumatraPath = Path.Combine(AppContext.BaseDirectory, "SumatraPDF.exe");
            if (File.Exists(sumatraPath))
            {
                var settings = BuildSumatraSettings(job.PrintConfig);
                var psi = new ProcessStartInfo
                {
                    FileName = sumatraPath,
                    Arguments = $"-print-to \"{job.OsPrinterName}\" -print-settings \"{settings}\" -silent \"{safeFile}\"",
                    CreateNoWindow = true,
                    UseShellExecute = false,
                };
                using var proc = Process.Start(psi) ?? throw new InvalidOperationException("Failed to launch SumatraPDF");
                await proc.WaitForExitAsync(ct);
                if (proc.ExitCode != 0)
                {
                    throw new InvalidOperationException($"SumatraPDF exited with code {proc.ExitCode}");
                }
            }
            else
            {
                var psi = new ProcessStartInfo
                {
                    FileName = safeFile,
                    Verb = "PrintTo",
                    Arguments = $"\"{job.OsPrinterName}\"",
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                    UseShellExecute = true,
                };
                using var proc = Process.Start(psi);
                if (proc is not null)
                {
                    await Task.Delay(TimeSpan.FromSeconds(3), ct);
                }
            }
        }
        finally
        {
            SecureDelete(safeFile);
        }
    }

    private static string BuildSumatraSettings(PrintConfigPayload cfg)
    {
        var parts = new List<string>
        {
            cfg.ColorMode.Equals("COLOR", StringComparison.OrdinalIgnoreCase) ? "color" : "monochrome",
            cfg.Duplex ? "duplex" : "simplex",
            $"{Math.Clamp(cfg.Copies, 1, 500)}x",
        };
        if (!string.Equals(cfg.PageRange, "ALL", StringComparison.OrdinalIgnoreCase))
        {
            parts.Add(cfg.PageRange);
        }
        return string.Join(",", parts);
    }

    private static void SecureDelete(string filePath)
    {
        try
        {
            if (!File.Exists(filePath)) return;
            var len = new FileInfo(filePath).Length;
            if (len > 0)
            {
                var wipe = new byte[Math.Min(len, 65536)];
                RandomNumberGenerator.Fill(wipe);
                using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Write, FileShare.None);
                long remaining = len;
                while (remaining > 0)
                {
                    int toWrite = (int)Math.Min(remaining, wipe.Length);
                    fs.Write(wipe, 0, toWrite);
                    remaining -= toWrite;
                }
                fs.Flush(flushToDisk: true);
            }
            File.Delete(filePath);
        }
        catch
        {
            try { File.Delete(filePath); } catch { /* ignore cleanup error */ }
        }
    }
}
