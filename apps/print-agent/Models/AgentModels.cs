using System.Text.Json.Serialization;

namespace PrintFlow.Agent.Models;

public sealed record AgentConfig(
    string ApiBaseUrl,
    string ApiKey,
    string PairingId,
    string ShopId,
    string MachineName
);

public sealed record PairRequest(
    [property: JsonPropertyName("pairingCode")] string PairingCode,
    [property: JsonPropertyName("machineName")] string MachineName
);

public sealed record PairResponse(
    [property: JsonPropertyName("pairingId")] string PairingId,
    [property: JsonPropertyName("shopId")] string ShopId,
    [property: JsonPropertyName("apiKey")] string ApiKey
);

public sealed record HeartbeatPrinter(
    [property: JsonPropertyName("osPrinterName")] string OsPrinterName,
    [property: JsonPropertyName("status")] string Status
);

public sealed record HeartbeatRequest(
    [property: JsonPropertyName("printers")] List<HeartbeatPrinter> Printers
);

public sealed record NextJobResponse(
    [property: JsonPropertyName("job")] PrintJobPayload? Job
);

public sealed record PrintConfigPayload(
    [property: JsonPropertyName("colorMode")] string ColorMode,
    [property: JsonPropertyName("duplex")] bool Duplex,
    [property: JsonPropertyName("copies")] int Copies,
    [property: JsonPropertyName("paperSize")] string PaperSize,
    [property: JsonPropertyName("pageRange")] string PageRange
);

public sealed record PrintJobPayload(
    [property: JsonPropertyName("jobId")] string JobId,
    [property: JsonPropertyName("orderId")] string OrderId,
    [property: JsonPropertyName("orderCode")] string OrderCode,
    [property: JsonPropertyName("dailyTokenNo")] int? DailyTokenNo,
    [property: JsonPropertyName("attemptNo")] int AttemptNo,
    [property: JsonPropertyName("osPrinterName")] string OsPrinterName,
    [property: JsonPropertyName("printConfig")] PrintConfigPayload PrintConfig,
    [property: JsonPropertyName("downloadUrl")] string DownloadUrl
);

public sealed record JobStatusRequest(
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("errorMessage")] string? ErrorMessage = null
);
