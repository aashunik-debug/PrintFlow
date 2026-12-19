using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using PrintFlow.Agent.Models;

namespace PrintFlow.Agent.Services;

/// <summary>
/// Stores paired API key encrypted via Windows DPAPI (CurrentUser scope)
/// so credentials are never written to disk in plaintext.
/// </summary>
public sealed class SecureConfigStore
{
    private readonly string _configPath;

    public SecureConfigStore()
    {
        var dir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "PrintFlowAgent"
        );
        Directory.CreateDirectory(dir);
        _configPath = Path.Combine(dir, "agent.dpapi.bin");
    }

    public void Save(AgentConfig config)
    {
        var json = JsonSerializer.Serialize(config);
        var plainBytes = Encoding.UTF8.GetBytes(json);
        var protectedBytes = ProtectedData.Protect(plainBytes, null, DataProtectionScope.CurrentUser);
        File.WriteAllBytes(_configPath, protectedBytes);
    }

    public AgentConfig? Load()
    {
        if (!File.Exists(_configPath)) return null;
        try
        {
            var protectedBytes = File.ReadAllBytes(_configPath);
            var plainBytes = ProtectedData.Unprotect(protectedBytes, null, DataProtectionScope.CurrentUser);
            return JsonSerializer.Deserialize<AgentConfig>(Encoding.UTF8.GetString(plainBytes));
        }
        catch
        {
            return null;
        }
    }
}
