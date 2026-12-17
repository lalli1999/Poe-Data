#!/usr/bin/env bash
# Publishes files to the `data` branch WITHOUT touching the other jobs' files.
#   usage: bash publish.sh "<commit message>" <file or dir>...
# The branch stays a single orphan commit (replaced each run), but every run starts from the CURRENT
# origin/data tree and only adds/replaces the paths it is given, so the price job and the castle job
# never wipe each other's files. Both workflows also share the concurrency group "data-branch"; on top of
# that the push uses --force-with-lease, and if the branch moved meanwhile the tree is rebuilt (max 3 tries).
# Only git objects are pushed (the remote already has the unchanged blobs), and nothing is pushed if nothing changed.
set -euo pipefail
msg="$1"; shift
[ "$#" -gt 0 ] || { echo "publish.sh: nothing to publish"; exit 0; }
export GIT_INDEX_FILE="$(mktemp -d)/index"
for try in 1 2 3; do
  rc=0; git ls-remote --exit-code --heads origin data >/dev/null || rc=$?
  if [ "$rc" = 0 ]; then
    git fetch -q --depth=1 origin +refs/heads/data:refs/remotes/origin/data
    old=$(git rev-parse refs/remotes/origin/data)
    git read-tree "$old^{tree}"
  elif [ "$rc" = 2 ]; then
    old=""; git read-tree --empty           # the branch does not exist yet
  else
    echo "publish.sh: cannot reach the remote (ls-remote exit $rc): not publishing"; exit 1
  fi
  while IFS= read -r -d '' f; do
    git update-index --add --cacheinfo "100644,$(git hash-object -w "$f"),${f#./}"
  done < <(find "$@" -type f -print0)
  tree=$(git write-tree)
  if [ -n "$old" ] && [ "$tree" = "$(git rev-parse "$old^{tree}")" ]; then echo "publish.sh: data branch already up to date"; exit 0; fi
  commit=$(GIT_AUTHOR_NAME=data-bot GIT_AUTHOR_EMAIL=data-bot@users.noreply.github.com \
           GIT_COMMITTER_NAME=data-bot GIT_COMMITTER_EMAIL=data-bot@users.noreply.github.com \
           git commit-tree "$tree" -m "$msg")
  if git push -q --force-with-lease="refs/heads/data:$old" origin "$commit:refs/heads/data"; then
    echo "publish.sh: published $commit ($msg)"; exit 0
  fi
  echo "publish.sh: the data branch moved during this run, rebuilding (try $try)"; sleep $((try * 5))
done
echo "publish.sh: could not publish after 3 tries"; exit 1
