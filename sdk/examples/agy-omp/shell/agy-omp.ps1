# Dot-source from your PowerShell profile to opt in to the agy-omp UI in Tern.
if ($env:TERM_PROGRAM -ceq 'tern' -and $env:TERN_TSP -cne '0') {
	function agy {
		# Look up an application explicitly; a bare agy call would recurse.
		if (($args.Count -gt 0 -and $args[0] -ceq 'acp') -or $env:TERM_PROGRAM -cne 'tern' -or $env:TERN_TSP -ceq '0') {
			$exe = Get-Command agy -CommandType Application -ErrorAction Ignore | Select-Object -First 1
			if (-not $exe) { throw 'agy: native agy not found on PATH.' }
		} else {
			$exe = Get-Command agy-omp -CommandType Application -ErrorAction Ignore | Select-Object -First 1
			if (-not $exe) { throw 'agy: agy-omp not found on PATH. Run bun link in sdk/examples/agy-omp and add Bun''s bin directory to PATH.' }
		}

		# PowerShell 7.3+ can preserve empty arguments and embedded quotes for executables.
		# Batch launchers still use PowerShell's normal Windows batch-file handling.
		if ($PSVersionTable.PSVersion -ge [version]'7.3' -and [IO.Path]::GetExtension($exe.Path) -notin '.bat', '.cmd') {
			$PSNativeCommandArgumentPassing = 'Standard'
		}
		& $exe @args
	}
	# An alias takes precedence over a function in an interactive shell.
	if (Test-Path Alias:agy) { Remove-Item Alias:agy -ErrorAction Stop }
}
