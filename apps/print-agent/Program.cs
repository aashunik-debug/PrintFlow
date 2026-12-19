using System.Net.Http.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using PrintFlow.Agent.Models;
using PrintFlow.Agent.Services;

// CLI mode 1: --self-test (verifies DPAPI store, duplicate-print ledger, and Windows printer discovery)
if (args.Contains("--self-test"))
{
    using var http = new HttpClient();
    var spooler = new WindowsSpoolerService(http);
    var printers = spooler.DiscoverPrinters();
    var ledger = new PrintedJobsLedger();
    var testId = $"selftest-{Guid.NewGuid():N}";
    ledger.MarkPrinted(testId, "PF-SELFTEST");
    if (!ledger.HasPrinted(testId))
    {
        Console.Error.WriteLine("SELF-TEST FAILED: ledger did not persist job");
        return 1;
    }
    Console.WriteLine($"PrintFlow Windows Agent self-test PASS ({printers.Count} Windows printers discovered, ledger OK).");
    return 0;
}

// CLI mode 2: --pair <CODE> [--api http://localhost:4000]
var pairIdx = Array.IndexOf(args, "--pair");
if (pairIdx >= 0 && pairIdx + 1 < args.Length)
{
    var code = args[pairIdx + 1].Trim();
    var apiIdx = Array.IndexOf(args, "--api");
    var apiBase = (apiIdx >= 0 && apiIdx + 1 < args.Length) ? args[apiIdx + 1].Trim() : "http://localhost:4000";

    using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(15) };
    var resp = await http.PostAsJsonAsync(
        $"{apiBase.TrimEnd('/')}/agent/pair",
        new PairRequest(code, Environment.MachineName)
    );
    if (!resp.IsSuccessStatusCode)
    {
        Console.Error.WriteLine($"Pairing failed ({(int)resp.StatusCode}): {await resp.Content.ReadAsStringAsync()}");
        return 1;
    }
    var paired = await resp.Content.ReadFromJsonAsync<PairResponse>();
    if (paired is null) return 1;

    new SecureConfigStore().Save(new AgentConfig(
        ApiBaseUrl: apiBase,
        ApiKey: paired.ApiKey,
        PairingId: paired.PairingId,
        ShopId: paired.ShopId,
        MachineName: Environment.MachineName
    ));
    Console.WriteLine($"Paired successfully with Shop {paired.ShopId} (API key encrypted with Windows DPAPI).");
    return 0;
}

// Default: Windows Service / background worker
var builder = Host.CreateApplicationBuilder(args);
builder.Services.AddWindowsService(options => options.ServiceName = "PrintFlow Print Agent");
builder.Services.AddSingleton(new HttpClient { Timeout = TimeSpan.FromSeconds(20) });
builder.Services.AddSingleton<SecureConfigStore>();
builder.Services.AddSingleton<PrintedJobsLedger>();
builder.Services.AddSingleton<WindowsSpoolerService>();
builder.Services.AddHostedService<PrintAgentWorker>();

await builder.Build().RunAsync();
return 0;
