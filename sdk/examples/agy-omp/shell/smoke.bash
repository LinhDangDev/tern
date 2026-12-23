#!/usr/bin/env bash
# Run with: bash --noprofile --norc sdk/examples/agy-omp/shell/smoke.bash
set -euo pipefail
shopt -s expand_aliases

shell_dir=${BASH_SOURCE[0]%/*}
tmp=$(mktemp -d)
trap '/bin/rm -rf "$tmp"' EXIT
cat > "$tmp/agy" <<'BIN'
#!/bin/bash
name=${0##*/}
printf '%s\n' "$name"
for arg; do printf '<%s>\n' "$arg"; done
if [[ $name == agy ]]; then exit 29; else exit 37; fi
BIN
cp "$tmp/agy" "$tmp/agy-omp"
chmod +x "$tmp/agy" "$tmp/agy-omp"
# The real launcher and provider must never be found, even on failure.
PATH=$tmp

affirm() {
	local expected_status=$1 expected_output=$2 actual_status=0 actual_output
	shift 2
	actual_output=$("$@" 2>&1) || actual_status=$?
	if [[ $actual_status != "$expected_status" || $actual_output != "$expected_output" ]]; then
		printf 'Expected status %s and %q, got status %s and %q\n' \
			"$expected_status" "$expected_output" "$actual_status" "$actual_output" >&2
		exit 1
	fi
}

unset TERM_PROGRAM TERN_TSP
source "$shell_dir/agy-omp.bash"
affirm 29 agy agy
[[ $(type -t agy) == file ]]
export TERM_PROGRAM=tern TERN_TSP=0
source "$shell_dir/agy-omp.bash"
affirm 29 agy agy
[[ $(type -t agy) == file ]]

unset TERN_TSP
alias agy='false'
source "$shell_dir/agy-omp.bash"
[[ $(type -t agy) == function ]]
affirm 37 agy-omp agy
affirm 37 $'agy-omp\n<--continue>\n<--sandbox>\n<--mode>\n<plan>\n<--add-dir>\n<dir with spaces>\n<>\n<a"b>\n<*>\n<acp>\n<--dangerously-skip-permissions>' \
	agy --continue --sandbox --mode plan --add-dir 'dir with spaces' '' 'a"b' '*' acp --dangerously-skip-permissions
affirm 29 $'agy\n<acp>\n<--process-per-session>\n<>' agy acp --process-per-session ''
affirm 29 $'agy\n<acp>' command agy acp
TERN_TSP=0 affirm 29 $'agy\n<--help>' agy --help

/bin/rm "$tmp/agy-omp"
affirm 127 "agy: agy-omp not found on PATH. Run bun link in sdk/examples/agy-omp and add Bun's bin directory to PATH." agy
printf 'Bash launcher smoke passed\n'
