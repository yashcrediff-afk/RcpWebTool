$ErrorActionPreference = 'Stop'

$tunnelClient = Get-Command 'tunnel-client.exe', 'tunnel-client' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $tunnelClient) {
    Write-Host 'The official tunnel-client was not found on PATH.' -ForegroundColor Yellow
    Write-Host 'Install it from https://platform.openai.com/settings/organization/tunnels, then run this script again.'
    exit 1
}

$node = Get-Command 'node.exe', 'node' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) {
    Write-Host 'Node.js was not found on PATH.' -ForegroundColor Red
    exit 1
}

$tunnelId = (Read-Host 'OpenAI Secure MCP Tunnel ID').Trim()
if ($tunnelId -notmatch '^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$') {
    Write-Host 'Tunnel ID format is invalid. Use the complete ID shown in OpenAI Tunnel Settings.' -ForegroundColor Red
    exit 1
}

$secureKey = Read-Host 'OpenAI runtime API key (input hidden)' -AsSecureString
if ($secureKey.Length -eq 0) {
    Write-Host 'Runtime API key cannot be empty.' -ForegroundColor Red
    exit 1
}
$keyPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
try {
    $runtimeKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($keyPointer)
}
finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($keyPointer)
}

$env:CONTROL_PLANE_API_KEY = $runtimeKey
$mcpServer = Join-Path $PSScriptRoot 'mcp-server.js'
if (-not (Test-Path -LiteralPath $mcpServer -PathType Leaf)) {
    Write-Host 'mcp-server.js was not found. Run this script from the installed RCP Web Tool folder.' -ForegroundColor Red
    $env:CONTROL_PLANE_API_KEY = $null
    exit 1
}
$mcpCommand = '"' + $node.Source + '" "' + $mcpServer + '"'

try {
    Write-Host 'Starting the ChatGPT tunnel. Keep this window open while using the connector.' -ForegroundColor Green
    Write-Host 'Press Ctrl+C here when you are finished.'
    & $tunnelClient.Source run --control-plane.tunnel-id $tunnelId --mcp.command $mcpCommand
    if ($LASTEXITCODE -ne 0) { throw 'The tunnel-client stopped with an error.' }
}
catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
finally {
    $env:CONTROL_PLANE_API_KEY = $null
    $runtimeKey = $null
}
