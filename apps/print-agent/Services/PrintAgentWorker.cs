using System.Net.Http.Json;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using PrintFlow.Agent.Models;

namespace PrintFlow.Agent.Services;

public sealed class PrintAgentWorker : BackgroundService
{
    private readonly ILogger<PrintAgentWorker> _logger;
    private readonly SecureConfigStore _configStore;
    private readonly PrintedJobsLedger _ledger;
    private readonly WindowsSpoolerService _spooler;
    private readonly HttpClient _http;

    public PrintAgentWorker(
        ILogger<PrintAgentWorker> logger,
        SecureConfigStore configStore,
        PrintedJobsLedger ledger,
        WindowsSpoolerService spooler,
        HttpClient http)
    {
        _logger = logger;
        _configStore = configStore;
        _ledger = ledger;
        _spooler = spooler;
        _http = http;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var config = _configStore.Load();
        if (config is null)
        {
            _logger.LogWarning("PrintFlow Agent is not paired yet. Run: dotnet run -- --pair <CODE> --api http://localhost:4000");
            return;
        }

        _http.DefaultRequestHeaders.Remove("X-Agent-Key");
        _http.DefaultRequestHeaders.Add("X-Agent-Key", config.ApiKey);
        _logger.LogInformation("PrintFlow Agent online for Shop {ShopId} ({Machine})", config.ShopId, config.MachineName);

        var lastHeartbeat = DateTimeOffset.MinValue;

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (DateTimeOffset.UtcNow - lastHeartbeat >= TimeSpan.FromSeconds(15))
                {
                    var printers = _spooler.DiscoverPrinters();
                    var hbRes = await _http.PostAsJsonAsync(
                        $"{config.ApiBaseUrl.TrimEnd('/')}/agent/heartbeat",
                        new HeartbeatRequest(printers),
                        stoppingToken
                    );
                    if (hbRes.IsSuccessStatusCode)
                    {
                        lastHeartbeat = DateTimeOffset.UtcNow;
                    }
                    else
                    {
                        _logger.LogWarning("Heartbeat rejected with HTTP {Status}", (int)hbRes.StatusCode);
                    }
                }

                var nextRes = await _http.GetFromJsonAsync<NextJobResponse>(
                    $"{config.ApiBaseUrl.TrimEnd('/')}/agent/jobs/next",
                    stoppingToken
                );

                if (nextRes?.Job is { } job)
                {
                    await ProcessJobAsync(config.ApiBaseUrl, job, stoppingToken);
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Agent loop error; retrying in 5s");
            }

            await Task.Delay(TimeSpan.FromSeconds(3), stoppingToken);
        }
    }

    private async Task ProcessJobAsync(string apiBaseUrl, PrintJobPayload job, CancellationToken ct)
    {
        var statusUrl = $"{apiBaseUrl.TrimEnd('/')}/agent/jobs/{job.JobId}/status";

        if (_ledger.HasPrinted(job.JobId))
        {
            _logger.LogWarning("Duplicate-print blocked by local ledger for Job {JobId} ({OrderCode})", job.JobId, job.OrderCode);
            await _http.PostAsJsonAsync(statusUrl, new JobStatusRequest("PRINTED"), ct);
            return;
        }

        try
        {
            await _http.PostAsJsonAsync(statusUrl, new JobStatusRequest("SPOOLING"), ct);
            await _spooler.DownloadAndSpoolAsync(job, ct);
            _ledger.MarkPrinted(job.JobId, job.OrderCode);
            await _http.PostAsJsonAsync(statusUrl, new JobStatusRequest("PRINTED"), ct);
            _logger.LogInformation("Printed & shredded temp PDF for Order {OrderCode} (Token #{Token})", job.OrderCode, job.DailyTokenNo);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed printing Job {JobId}", job.JobId);
            await _http.PostAsJsonAsync(statusUrl, new JobStatusRequest("ERROR", ex.Message), ct);
        }
    }
}
