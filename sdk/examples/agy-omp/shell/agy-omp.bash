# Source from your Bash startup file to opt in to the agy-omp UI in Tern.
if [[ ${TERM_PROGRAM-} == tern && ${TERN_TSP-} != 0 ]]; then
	function agy {
		# Use PATH, not this function, when called for raw ACP or with TSP off.
		if [[ ${1-} == acp || ${TERM_PROGRAM-} != tern || ${TERN_TSP-} == 0 ]]; then
			builtin command agy "$@"
			return
		fi

		local launcher
		if ! launcher=$(builtin type -P agy-omp); then
			printf '%s\n' "agy: agy-omp not found on PATH. Run bun link in sdk/examples/agy-omp and add Bun's bin directory to PATH." >&2
			return 127
		fi
		"$launcher" "$@"
	}
	# An alias takes precedence over a function in an interactive shell.
	builtin unalias agy 2>/dev/null || :
fi
