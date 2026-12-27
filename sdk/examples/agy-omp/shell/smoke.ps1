# Windows: pwsh -NoProfile -NonInteractive -File sdk/examples/agy-omp/shell/smoke.ps1
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$wrapper = Join-Path $PSScriptRoot 'agy-omp.ps1'
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('agy-omp-smoke-' + [guid]::NewGuid())
$native = Join-Path $tmp 'agy.exe'
$launcher = Join-Path $tmp 'agy-omp.exe'
$bun = Get-Command bun -CommandType Application -ErrorAction Stop | Select-Object -First 1
$original = @($env:PATH, $env:TERM_PROGRAM, $env:TERN_TSP)

function Assert-Launch([int] $status, [string[]] $lines, [scriptblock] $run) {
	$actual = @(& $run)
	if ($LASTEXITCODE -ne $status -or ($actual -join "`n") -cne ($lines -join "`n")) {
		throw "Expected exit $status and [$($lines -join ', ')], got exit $LASTEXITCODE and [$($actual -join ', ')]."
	}
}

New-Item -ItemType Directory -Path $tmp | Out-Null
try {
	# Use Windows PowerShell's compiler to make a tiny fake native executable.
	# .cmd files would exercise batch quoting rather than native argv forwarding.
	$source = @'
using System;
using System.IO;
public class FakeAgy {
	public static int Main(string[] args) {
		string name = Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]);
		Console.WriteLine(name);
		foreach (string value in args) Console.WriteLine("<" + value + ">");
		return name == "agy" ? 29 : 37;
	}
}
'@
	$command = @"
`$ErrorActionPreference = 'Stop'
`$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
$source
'@ -OutputType ConsoleApplication -OutputAssembly '$($native.Replace("'", "''"))'
"@
	$compiler = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
	& $compiler -NoProfile -NonInteractive -EncodedCommand ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command)))
	if ($LASTEXITCODE -ne 0) { throw 'Could not compile fake agy executable.' }
	Copy-Item -LiteralPath $native -Destination $launcher

	# The real launcher and provider must never be found, even on failure.
	$env:PATH = $tmp
	$env:TERM_PROGRAM = $null
	$env:TERN_TSP = $null
	. $wrapper
	Assert-Launch 29 @('agy') { agy }
	$env:TERM_PROGRAM = 'tern'
	$env:TERN_TSP = '0'
	. $wrapper
	Assert-Launch 29 @('agy') { agy }
	if ((Get-Command agy).CommandType -ne 'Application') { throw 'Disabled sourcing replaced the native command.' }

	$env:TERN_TSP = $null
	Set-Alias agy Get-Location
	. $wrapper
	Assert-Launch 37 @('agy-omp') { agy }
	Assert-Launch 37 @('agy-omp', '<--continue>', '<--sandbox>', '<--mode>', '<plan>', '<--add-dir>', '<dir with spaces>', '<*>', '<acp>', '<--dangerously-skip-permissions>') {
		agy --continue --sandbox --mode plan --add-dir 'dir with spaces' '*' acp --dangerously-skip-permissions
	}
	if ($PSVersionTable.PSVersion -ge [version]'7.3') {
		Assert-Launch 37 @('agy-omp', '<>', '<a"b>') { agy '' 'a"b' }
	}
	Assert-Launch 29 @('agy', '<acp>', '<--process-per-session>') { agy acp --process-per-session }
	Assert-Launch 29 @('agy', '<acp>') { & (Get-Command agy -CommandType Application) acp }
	Assert-Launch 29 @('agy', '<acp>', '<--process-per-session>') {
		@'
const child = Bun.spawnSync(['agy', 'acp', '--process-per-session'], { stdout: 'inherit', stderr: 'inherit' });
process.exit(child.exitCode);
'@ | & $bun -
	}
	$env:TERN_TSP = '0'
	Assert-Launch 29 @('agy', '<--help>') { agy --help }
	$env:TERN_TSP = '1'

	Remove-Item -LiteralPath $launcher
	try {
		agy
		throw 'Expected a missing launcher error.'
	} catch {
		if ($_.Exception.Message -notlike 'agy: agy-omp not found on PATH. Run bun link*') { throw }
	}
	Write-Output 'PowerShell launcher smoke passed'
} finally {
	$env:PATH, $env:TERM_PROGRAM, $env:TERN_TSP = $original
	Remove-Item -LiteralPath $tmp -Recurse -Force
}
