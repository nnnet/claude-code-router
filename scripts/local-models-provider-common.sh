#!/usr/bin/env bash
set -Eeuo pipefail
set +x
umask 077

provider="$1"
shift
die() { printf '%s: %s\n' "$provider" "$2" >&2; exit "$1"; }
case "$provider" in
  ollama) prefix=OLLAMA; port=11434 ;;
  lmstudio) prefix=LMSTUDIO; port=1234 ;;
  *) die 1 'неизвестный локальный провайдер' ;;
esac
format=table
while (( $# )); do
  case "$1" in
    --format) (( $# >= 2 )) || die 1 '--format требует значение'; format="$2"; shift 2 ;;
    --format=*) format="${1#*=}"; shift ;;
    -h|--help)
      printf 'Usage: get-free-models-%s.sh [--format table|json|ids|json-ids|sizes]\n' "$provider"
      printf '%s_BASE_URL defaults to http://127.0.0.1:%s. Optional auth: %s_API_KEY.\n' "$prefix" "$port" "$prefix"
      exit 0 ;;
    *) die 1 "неизвестный параметр: $1" ;;
  esac
done
case "$format" in
  table|json|ids|json-ids|sizes) ;;
  *) die 1 'форматы: table, json, ids, json-ids, sizes' ;;
esac

url_env="${prefix}_BASE_URL"
key_env="${prefix}_API_KEY"
base="${!url_env:-http://127.0.0.1:$port}"
base="${base%/}"
base="${base%/v1}"
[[ "$base" =~ ^https?://[^/?#[:space:]@]+(/[^?#[:space:]]*)?$ ]] || die 1 "некорректный $url_env"
key="${!key_env:-}"
[[ "$key" != *$'\r'* && "$key" != *$'\n'* ]] || die 1 "некорректный $key_env"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/ccr-local-models.XXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
printf 'Accept: application/json\n' > "$tmp/headers"
if [[ -n "$key" ]]; then
  printf 'Authorization: Bearer %s\n' "$key" >> "$tmp/headers"
fi

request() {
  local endpoint="$1" output="$2" code
  shift 2
  if curl --disable -fsS --noproxy '*' --connect-timeout 2 --max-time 10 \
      --header "@$tmp/headers" "$@" --output "$output" "$base$endpoint"; then
    return
  else
    code=$?
  fi
  case "$code" in
    6|7|28|52|55|56) die 3 "локальный API недоступен ($url_env, curl $code)" ;;
    *) die 1 "запрос $endpoint завершился ошибкой (curl $code)" ;;
  esac
}

if [[ "$provider" == ollama ]]; then
  request /api/tags "$tmp/tags"
  jq -e '
    if (.models | type) == "array" then
      [.models[] | select((.remote_model // "") == "" and (.remote_host // "") == "")
       | (.model // .name) | select(type == "string" and length > 0)] | unique
    else error("invalid Ollama model catalog") end
  ' "$tmp/tags" > "$tmp/candidate-array" || die 1 'некорректный каталог Ollama'
  jq -r '.[]' "$tmp/candidate-array" > "$tmp/candidates"
  while IFS= read -r model; do
    jq -nc --arg model "$model" '{model:$model}' > "$tmp/request"
    request /api/show "$tmp/show" --header 'Content-Type: application/json' --data-binary "@$tmp/request"
    jq -c --arg id "$model" '
      if (.capabilities | type) == "array" then
        select(.capabilities | index("completion")) | {id:$id}
      else error("invalid Ollama model capabilities") end
    ' "$tmp/show" || die 1 'не удалось разобрать возможности модели Ollama'
  done < "$tmp/candidates" | jq -cs '.' > "$tmp/models"
else
  request /api/v1/models "$tmp/native"
  request /v1/models "$tmp/openai"
  jq -e --slurpfile available "$tmp/openai" '
    if (.models | type) != "array" or ($available[0].data | type) != "array" then
      error("invalid LM Studio model catalog")
    else
      [$available[0].data[].id] as $ids
      | [.models[] | select(.type == "llm") | . as $model
         | (.key, .loaded_instances[]?.id) as $id
         | select(($id | type) == "string" and ($ids | index($id)) != null)
         | {id:$id} + (if ($model.max_context_length | type) == "number" and $model.max_context_length > 0
                       then {ctx:$model.max_context_length} else {} end)]
      | unique_by(.id)
    end
  ' "$tmp/native" > "$tmp/models" || die 1 'некорректный каталог LM Studio'
fi
jq -e 'length > 0' "$tmp/models" >/dev/null || die 3 'нет доступных чат-моделей'
case "$format" in
  table) jq -r '["MODEL", "CONTEXT"], (.[] | [.id, (.ctx // "-")]) | @tsv' "$tmp/models" ;;
  json) jq . "$tmp/models" ;;
  ids) jq -r '.[].id' "$tmp/models" ;;
  json-ids) jq 'map(.id)' "$tmp/models" ;;
  sizes) jq 'map(select(has("ctx")) | {key:.id,value:{ctx}}) | from_entries' "$tmp/models" ;;
esac
