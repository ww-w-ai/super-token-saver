if [ "$1" = codex ]; then
  default="$HOME/.codex"; active="${CODEX_HOME:-$default}"; dirs="sessions archived_sessions"
else
  default="$HOME/.claude"; active="${CLAUDE_CONFIG_DIR:-$default}"; dirs=projects
fi
IFS=: read -r -a extra <<< "${SUPER_TOKEN_SAVER_CONFIG_DIRS:-}"
for base in "$active" "$default" ${extra[@]+"${extra[@]}"} "$HOME/Library/Application Support/vmux/accounts/"* "$HOME/Library/Application Support/ai.ww-w.vmux/accounts/"*; do
  for dir in $dirs; do
    [ -n "$base" ] && [ -d "$base/$dir" ] || continue
    found=$(find -H "$base/$dir" -type f -name "$2" -print -quit 2>/dev/null || :)
    if [ -n "$found" ]; then printf '%s' "$found"; exit 0; fi
  done
done
