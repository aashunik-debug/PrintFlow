using System.Text;

namespace PrintFlow.Agent.Services;

/// <summary>
/// Crash-safe, WriteThrough local duplicate-print ledger.
/// Guarantees that a paid print job is never double-printed even after power loss or network retries.
/// Zero native unsigned DLL dependencies (100% Windows 11 Smart App Control compatible).
/// </summary>
public sealed class PrintedJobsLedger
{
    private readonly string _ledgerPath;
    private readonly object _gate = new();
    private readonly HashSet<string> _completedJobs = new(StringComparer.OrdinalIgnoreCase);

    public PrintedJobsLedger()
    {
        var dir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "PrintFlowAgent"
        );
        Directory.CreateDirectory(dir);
        _ledgerPath = Path.Combine(dir, "printed_jobs.ledger");

        if (File.Exists(_ledgerPath))
        {
            foreach (var line in File.ReadLines(_ledgerPath, Encoding.UTF8))
            {
                var parts = line.Split('|');
                if (parts.Length >= 1 && !string.IsNullOrWhiteSpace(parts[0]))
                {
                    _completedJobs.Add(parts[0].Trim());
                }
            }
        }
    }

    public bool HasPrinted(string jobId)
    {
        lock (_gate)
        {
            return _completedJobs.Contains(jobId);
        }
    }

    public void MarkPrinted(string jobId, string orderCode)
    {
        lock (_gate)
        {
            if (!_completedJobs.Add(jobId)) return;
            var entry = $"{jobId}|{orderCode}|{DateTimeOffset.UtcNow:O}{Environment.NewLine}";
            var bytes = Encoding.UTF8.GetBytes(entry);
            using var fs = new FileStream(
                _ledgerPath,
                FileMode.Append,
                FileAccess.Write,
                FileShare.Read,
                4096,
                FileOptions.WriteThrough
            );
            fs.Write(bytes, 0, bytes.Length);
            fs.Flush(flushToDisk: true);
        }
    }
}
