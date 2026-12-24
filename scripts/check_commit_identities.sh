#!/usr/bin/env bash
# Fails when a commit in the given revision range (default: HEAD) names the maintainer as author, committer, or in a
# Co-authored-by or Signed-off-by trailer. The maintainer's own work is committed as Claude or as Grok so that the maintainer
# never appears in the contributor list of the repository page; other contributors commit under their own names and
# are not checked. See AGENTS.md.
#
# Git alone sees only the maintainer's GitHub noreply address. When GITHUB_REPOSITORY is set and `gh` can reach the
# API (as in CI), the script also asks GitHub which account each commit belongs to, which covers every address linked
# to the maintainer's account.
#
# The script runs under the bash 3.2 that macOS ships as /bin/bash, so it avoids mapfile, associative arrays and the
# ${var,,} case conversion, and it never expands an empty array, which bash 3.2 rejects under set -u.
set -euo pipefail

maintainer="${MAINTAINER:-x96x64}"
noreply="^([0-9]+\+)?${maintainer}@users\.noreply\.github\.com$"
failures=0
tab=$'\t'
nl=$'\n'

lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

report() {
  echo "::error::$1"
  failures=$((failures + 1))
}

# A failing rev-list must stop the script instead of leaving an empty list that would pass.
revisions=$(git rev-list "${@:-HEAD}")
commits=()
while IFS= read -r sha; do
  if [[ -n "$sha" ]]; then
    commits+=("$sha")
  fi
done <<<"$revisions"
count=${#commits[@]}

for sha in ${commits[@]+"${commits[@]}"}; do
  while IFS=$'\t' read -r role email; do
    [[ -z "$email" ]] && continue
    if [[ "$(lower "$email")" =~ $noreply ]]; then
      report "$sha names the maintainer as $role ($email)"
    fi
  done < <(
    git show -s --format=$'author\t%ae%ncommitter\t%ce' "$sha"
    git show -s --format='%(trailers:key=Co-authored-by,key=Signed-off-by,valueonly,unfold)' "$sha" |
      sed -n "s/.*<\\(.*\\)>.*/trailer${tab}\\1/p"
  )
done

if [[ -n "${GITHUB_REPOSITORY:-}" && $count -gt 0 ]]; then
  # The commits not yet listed by GitHub, each on its own line between newlines.
  wanted="$nl$(printf '%s\n' "${commits[@]}")$nl"
  remaining=$count
  page=1
  while ((remaining > 0)); do
    lines=$(gh api "repos/$GITHUB_REPOSITORY/commits?sha=${commits[0]}&per_page=100&page=$page" \
      --jq '.[] | [.sha, (.author.login // ""), (.committer.login // "")] | @tsv')
    [[ -z "$lines" ]] && break
    while IFS=$'\t' read -r sha author committer; do
      [[ "$wanted" == *"$nl$sha$nl"* ]] || continue
      wanted=${wanted/"$nl$sha$nl"/$nl}
      remaining=$((remaining - 1))
      if [[ "$(lower "$author")" == "$(lower "$maintainer")" ]]; then
        report "$sha has the maintainer's account ($author) as author"
      fi
      if [[ "$(lower "$committer")" == "$(lower "$maintainer")" ]]; then
        report "$sha has the maintainer's account ($committer) as committer"
      fi
    done <<<"$lines"
    page=$((page + 1))
  done
  if ((remaining > 0)); then
    report "GitHub did not list $remaining of the commits, so their accounts were not checked"
  fi
fi

if ((failures > 0)); then
  echo "$failures problem(s) in $count commit(s). Rewrite the commits as AGENTS.md describes." >&2
  exit 1
fi
echo "None of the $count commit(s) names the maintainer."
