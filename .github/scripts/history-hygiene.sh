#!/usr/bin/env bash
# history-hygiene (omp-ng): fail when a commit this fork adds carries data that
# must never reach a public repository — employer or family identifiers, company
# tooling hosts, ticket keys, or notes about how the code was obtained.
#
# Upstream history is exempt on purpose: it is already public and its credits are
# legitimate attribution. Only commits that are not reachable from the upstream
# base are scanned.
#
# Usage: history-hygiene.sh [<base-ref>]
#   <base-ref> defaults to origin/main, then to the pinned FORK_BASE below.
# Exit: 0 clean, 1 findings, 2 cannot determine a base (never silently pass).
set -euo pipefail

FORK_BASE="${FORK_BASE:-4193d01cbec}"

base="${1:-}"
if [ -z "$base" ]; then
	if git rev-parse --verify --quiet origin/main >/dev/null; then
		base=origin/main
	else
		base="$FORK_BASE"
	fi
fi

if ! git rev-parse --verify --quiet "$base^{commit}" >/dev/null; then
	echo "history-hygiene: base '$base' is not a commit here; fetch it or pass one explicitly" >&2
	exit 2
fi

# Employer and family identifiers, company tooling hosts, and ticket keys.
PATTERN='(elena|vladimir|lev|olga|pay|vir|robot)@trukhin\.com'
PATTERN+='|trukhin\.yuri\.(pay|vir)@gmail\.com'
PATTERN+='|(cloudlinux|tuxcare)\.(atlassian\.net|slack\.com|slite\.com|workable\.com)'
PATTERN+='|corp\.cloudlinux\.com'
PATTERN+='|[a-z0-9._%+-]+@(cloudlinux|tuxcare)\.com'
PATTERN+='|\b(GSR|IDO|INFRAIAAS|DEF|CLN|KRN|ELS|CLOS|TC)-[0-9]{2,6}\b'
PATTERN+='|\b(Yuri|Trukhin)\b'

# How the code was obtained is not a fact for a public repository.
PATTERN+='|reverse[- ]engineer|decompil|clean[- ]room|reimplement(ed|ation)? (of|from) (a )?(proprietary|closed)'

findings=0
while IFS=$'\x1f' read -r sha subject; do
	[ -n "$sha" ] || continue
	body=$(git log -1 --format='%B' "$sha")
	if printf '%s\n%s\n' "$subject" "$body" | grep -qiE "$PATTERN"; then
		printf 'history-hygiene: %s %s\n' "${sha:0:12}" "$subject"
		printf '%s\n%s\n' "$subject" "$body" | grep -inE "$PATTERN" | sed 's/^/    /' | head -5
		findings=$((findings + 1))
	fi
done < <(git log --format='%H%x1f%s' "$base..HEAD")

if [ "$findings" -gt 0 ]; then
	echo "history-hygiene: $findings commit(s) above must be reworded before this branch is published" >&2
	exit 1
fi

echo "history-hygiene: clean ($(git rev-list --count "$base..HEAD") commit(s) since $base)"
