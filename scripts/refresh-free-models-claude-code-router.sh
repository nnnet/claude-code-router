#!/usr/bin/env bash
# Синхронизирует бесплатные модели с claude-code-router. Единственный источник
# model data — соседние get-free-models-<platform>.sh команды.
set -Eeuo pipefail
set +x
umask 077

info() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m warn\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mОШИБКА:\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: refresh-free-models-claude-code-router.sh [options]

Options:
  --platforms LIST  Comma-separated platforms. Default: every executable
                    get-free-models-*.sh next to this command.
  --dry-run         Do not save the CCR config and do not restart the service.
  -h, --help        Show this help.

Environment:
  CCR_URL, CCR_COMPOSE_SERVICE, CCR_PROJECT_DIR, CCR_BACKUP_DIR
  CCR_WEB_AUTH_TOKEN, CCR_RESTART_MODE=compose|gateway
  CCR_DRY_RUN=1, CCR_SKIP_POOL=1, CCR_POOL_ALLOW_DUPLICATES=1
  CCR_POOL_ENV_PREFIX_<PLATFORM>, CCR_POOL_LIMITS_<PLATFORM>
  OLLAMA_BASE_URL, OLLAMA_CCR_BASE_URL, LMSTUDIO_BASE_URL, LMSTUDIO_CCR_BASE_URL
EOF
}

PLATFORM_LIST=""
DRY_RUN="${CCR_DRY_RUN:-0}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --platforms)
      [[ $# -ge 2 ]] || die "--platforms требует список"
      PLATFORM_LIST="$2"
      shift 2
      ;;
    --platforms=*) PLATFORM_LIST="${1#*=}"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "неизвестный параметр: $1" ;;
  esac
done

CCR_SELF="$(readlink -f "${BASH_SOURCE[0]}")"
DEFAULT_SCRIPT_DIR="$(cd "$(dirname "$CCR_SELF")" && pwd)"
SCRIPT_DIR="${CCR_FREE_MODELS_SCRIPT_DIR:-$DEFAULT_SCRIPT_DIR}"
PROJECT_DIR="${CCR_PROJECT_DIR:-$(cd "$DEFAULT_SCRIPT_DIR/.." && pwd)}"
CCR_URL="${CCR_URL:-http://127.0.0.1:3458}"
COMPOSE_SERVICE="${CCR_COMPOSE_SERVICE:-ccr}"
RESTART_MODE="${CCR_RESTART_MODE:-compose}"
[[ "$RESTART_MODE" == compose || "$RESTART_MODE" == gateway ]] || die 'CCR_RESTART_MODE: ожидается compose или gateway'
BACKUP_DIR="${CCR_BACKUP_DIR:-$PROJECT_DIR/.ccr-config-backups}"
SKIP_POOL="${CCR_SKIP_POOL:-0}"
ALLOW_DUP="${CCR_POOL_ALLOW_DUPLICATES:-0}"
LOCAL_CONFIG_INPUT="${CCR_CONFIG_INPUT:-}"
LOCAL_CONFIG_OUTPUT="${CCR_CONFIG_OUTPUT:-}"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/ccr-free-model-refresh.XXXXXX")"
cleanup() {
  find "$TMP" -mindepth 1 -delete 2>/dev/null || true
  rmdir "$TMP" 2>/dev/null || true
}
trap cleanup EXIT

platform_metadata() {
  case "$1" in
    openrouter)
      jq -nc '{platform:"openrouter",upper:"OPENROUTER",name:"OpenRouter",host:"openrouter.ai",base_url:"https://openrouter.ai/api/v1",key_prefix:"OPENROUTER_API_KEY",limits:{rpm:20,rpd:50}}' ;;
    orcarouter)
      jq -nc '{platform:"orcarouter",upper:"ORCAROUTER",name:"OrcaRouter",host:"orcarouter.ai",base_url:"https://api.orcarouter.ai/v1",key_prefix:"ORCAROUTER_API_KEY",limits:{}}' ;;
    teamorouter)
      jq -nc '{platform:"teamorouter",upper:"TEAMOROUTER",name:"TeamoRouter",host:"teamorouter.com",base_url:"https://api.teamorouter.com/v1",key_prefix:"TEAMOROUTER_API_KEY",limits:{rpd:50}}' ;;
    kilo)
      jq -nc '{platform:"kilo",upper:"KILO",name:"Kilo Gateway",host:"kilo.ai",base_url:"https://ai-gateway.kilo.ai/api/v1",key_prefix:"KILO_API_KEY",limits:{}}' ;;
    ollama|lmstudio)
      local platform="$1" upper name port discovery_env router_env base override=false
      case "$platform" in
        ollama) upper=OLLAMA; name=Ollama; port=11434 ;;
        lmstudio) upper=LMSTUDIO; name='LM Studio'; port=1234 ;;
      esac
      discovery_env="${upper}_BASE_URL"
      router_env="${upper}_CCR_BASE_URL"
      [[ -z "${!router_env:-}" ]] || override=true
      base="${!router_env:-${!discovery_env:-http://127.0.0.1:$port}}"
      base="${base%/}"
      base="${base%/v1}/v1"
      [[ "$base" =~ ^https?://[^/?#[:space:]@]+(/[^?#[:space:]]*)?$ ]] || die "некорректный $router_env или $discovery_env"
      jq -nc --arg platform "$platform" --arg upper "$upper" --arg name "$name" --arg base "$base" \
        --argjson override "$override" '{platform:$platform,upper:$upper,name:$name,base_url:$base,
                                        override_url:$override,local:true,key_prefix:($upper+"_API_KEY"),limits:{}}' ;;
    *) return 1 ;;
  esac
}

discover_platforms() {
  local path name
  shopt -s nullglob
  for path in "$SCRIPT_DIR"/get-free-models-*.sh; do
    [[ -x "$path" ]] || continue
    name="${path##*/get-free-models-}"
    printf '%s\n' "${name%.sh}"
  done
  shopt -u nullglob
}

declare -a PLATFORMS=()
declare -A PLATFORM_SEEN=()
if [[ -z "$PLATFORM_LIST" ]]; then
  mapfile -t requested_platforms < <(discover_platforms | LC_ALL=C sort)
else
  PLATFORM_LIST="$(printf '%s' "$PLATFORM_LIST" | tr -d '[:space:]')"
  IFS=',' read -r -a requested_platforms <<< "$PLATFORM_LIST"
fi
for platform in "${requested_platforms[@]-}"; do
  [[ -n "$platform" ]] || die "список платформ содержит пустое имя"
  [[ "$platform" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "некорректное имя платформы: $platform"
  [[ -z "${PLATFORM_SEEN[$platform]-}" ]] || continue
  tool="$SCRIPT_DIR/get-free-models-$platform.sh"
  [[ -x "$tool" ]] || die "не найдена исполняемая discovery-команда: $tool"
  platform_metadata "$platform" >/dev/null || die "для платформы '$platform' нет CCR metadata"
  PLATFORM_SEEN[$platform]=1
  PLATFORMS+=("$platform")
done
(( ${#PLATFORMS[@]} > 0 )) || die "не найдено ни одной get-free-models-*.sh команды"

for cmd in jq curl; do
  command -v "$cmd" >/dev/null 2>&1 || die "не найдена команда: $cmd"
done
ACTIVE_CONTAINER=""
if [[ -z "$LOCAL_CONFIG_INPUT" ]] && command -v docker >/dev/null 2>&1; then
  rollout_state="$(git -C "$PROJECT_DIR" rev-parse --path-format=absolute --git-path ccr-blue-green/current.json 2>/dev/null || true)"
  if [[ -f "$rollout_state" && "${CCR_URL%/}" == http://127.0.0.1:* ]]; then
    active_record="$(jq -er --arg url "${CCR_URL%/}" '
      select(.phase == "green-live" and .public_url == $url)
      | [.green, .green_id] | select(all(.[]; type == "string" and length > 0)) | @tsv
    ' "$rollout_state" 2>/dev/null || true)"
    if [[ -n "$active_record" ]]; then
      IFS=$'\t' read -r active_name active_id <<< "$active_record"
      if [[ "$(docker inspect --type container --format '{{.Id}} {{.State.Running}}' "$active_name" 2>/dev/null || true)" == "$active_id true" ]]; then
        ACTIVE_CONTAINER="$active_name"
        [[ -n "${CCR_RESTART_MODE:-}" ]] || RESTART_MODE=gateway
      fi
    fi
  fi
fi

if [[ -z "$LOCAL_CONFIG_INPUT" && "$RESTART_MODE" == compose ]]; then
  command -v docker >/dev/null 2>&1 || die "не найдена команда: docker"
  [[ -f "$PROJECT_DIR/docker-compose.yml" ]] || die "нет docker-compose.yml в $PROJECT_DIR"
fi

wait_for_ccr() {
  local tries="${1:-60}" i
  for ((i = 1; i <= tries; i++)); do
    curl -fsS -o /dev/null --max-time 3 "$CCR_URL/" 2>/dev/null && return 0
    sleep 1
  done
  return 1
}

TOKEN="${CCR_WEB_AUTH_TOKEN:-}"
unset CCR_WEB_AUTH_TOKEN
ccr_rpc() {
  local method="$1" params_file="${2:-}" body="$TMP/rpc-request.json"
  if [[ -n "$params_file" ]]; then
    jq -nc --arg method "$method" --slurpfile params "$params_file" '{method:$method,args:[$params[0]]}' > "$body"
  else
    jq -nc --arg method "$method" '{method:$method,args:[]}' > "$body"
  fi
  curl --disable -fsS --max-time 60 -X POST "${CCR_URL%/}/api/ccr/rpc" \
    -H "@$TMP/rpc-headers" --data-binary @"$body"
}

if [[ -n "$LOCAL_CONFIG_INPUT" ]]; then
  [[ -f "$LOCAL_CONFIG_INPUT" ]] || die "не найден CCR_CONFIG_INPUT: $LOCAL_CONFIG_INPUT"
  cp "$LOCAL_CONFIG_INPUT" "$TMP/config.json"
else
  cd "$PROJECT_DIR"
  if [[ "$RESTART_MODE" == compose ]]; then
    service_state="$(docker compose ps --format '{{.State}}' "$COMPOSE_SERVICE" 2>/dev/null || true)"
    if [[ "$service_state" != "running" ]]; then
      info "Сервис $COMPOSE_SERVICE не запущен — поднимаю один раз"
      docker compose up -d "$COMPOSE_SERVICE"
    fi
  fi
  wait_for_ccr || die "$CCR_URL не отвечает"
  if [[ -z "$TOKEN" && -n "$ACTIVE_CONTAINER" ]]; then
    TOKEN="$(docker inspect --type container "$ACTIVE_CONTAINER" | jq -r '
      [.[0].Config.Env[] | select(startswith("CCR_WEB_AUTH_TOKEN=")) | sub("^CCR_WEB_AUTH_TOKEN="; "")][0] // ""
    ')"
  fi
  if [[ -z "$TOKEN" ]]; then
    location="$(curl -fsS -i --max-time 5 "$CCR_URL/" 2>/dev/null | tr -d '\r' | awk 'tolower($1)=="location:" {print $2}')"
    TOKEN="$(printf '%s' "$location" | sed -n 's/.*ccr_web_token=\([^&]*\).*/\1/p')"
  fi
  [[ -n "$TOKEN" && "$TOKEN" != *$'\r'* && "$TOKEN" != *$'\n'* ]] || die 'задайте корректный CCR_WEB_AUTH_TOKEN'
  printf 'x-ccr-web-auth: %s\ncontent-type: application/json\n' "$TOKEN" > "$TMP/rpc-headers"
  unset TOKEN
  ccr_rpc getConfig > "$TMP/rpc-config.json" || die "getConfig не выполнился"
  jq -e '.value' "$TMP/rpc-config.json" > "$TMP/config.json" || die "getConfig вернул ответ без value"
fi
jq -e 'type == "object" and (.Providers | type) == "array"' "$TMP/config.json" >/dev/null \
  || die "исходный конфиг не содержит массив Providers"

printf '%s\n' "${PLATFORMS[@]}" | jq -R -s 'split("\n") | map(select(length > 0))' > "$TMP/platforms.json"
info "Платформы: $(jq -r 'join(", ")' "$TMP/platforms.json")"

collect_credentials() {
  local platform="$1" metadata_file="$2" output_file="$3"
  local upper key_prefix prefix_override limits_override limits managed_prefix key_count
  local -a key_names=()
  upper="$(jq -r '.upper' "$metadata_file")"
  key_prefix="$(jq -r '.key_prefix' "$metadata_file")"
  prefix_override="CCR_POOL_ENV_PREFIX_${upper}"
  limits_override="CCR_POOL_LIMITS_${upper}"
  key_prefix="${!prefix_override:-$key_prefix}"
  limits="${!limits_override:-$(jq -c '.limits' "$metadata_file")}"
  jq -e 'type == "object"' <<< "$limits" >/dev/null 2>&1 || die "$limits_override должен быть JSON-объектом"
  managed_prefix="env-free-models-${platform}-"
  if [[ "$SKIP_POOL" == "1" ]]; then
    echo '[]' > "$output_file"
    return 0
  fi
  mapfile -t key_names < <(compgen -v | grep -E "^${key_prefix}([A-Za-z0-9_]*)$" | LC_ALL=C sort -V || true)
  if (( ${#key_names[@]} == 0 )); then
    warn "$platform: нет переменных $key_prefix* — credentials сохраняются"
    echo '[]' > "$output_file"
    return 0
  fi
  printf '%s\n' "${key_names[@]}" | jq -R -s 'split("\n") | map(select(length > 0))' > "$TMP/key-names-$platform.json"
  jq --arg prefix "$managed_prefix" --arg allow_dup "$ALLOW_DUP" --argjson limits "$limits" '
    [ .[] | {name:.,secret:($ENV[.] // "" | sub("^\\s+"; "") | sub("\\s+$"; "")),
               id:($prefix + (ascii_downcase | gsub("[^a-z0-9]+"; "-")))} ]
    | map(select(.secret != ""))
    | (if $allow_dup == "1" then .
       else reduce .[] as $row ([]; if any(.[]; .secret == $row.secret) then . else . + [$row] end) end)
    | map({api_key:.secret,enabled:true,id,limits:$limits,name,priority:1,weight:1})
  ' "$TMP/key-names-$platform.json" > "$output_file"
  key_count="$(jq 'length' "$output_file")"
  if (( key_count == 0 )); then
    warn "$platform: найденные переменные пусты — credentials сохраняются"
  else
    info "$platform: ключей из окружения $key_count (${key_names[*]})"
  fi
}

provider_match='def matches($provider; $m):
  if $m.local then
    $provider.id == $m.platform or
    any(($provider.api_base_url // $provider.baseUrl // ""), ($provider.capabilities[]?.baseUrl // "");
        (sub("/+$"; "") | sub("/v1$"; "")) == ($m.base_url | sub("/v1$"; "")))
  else
    ((($provider.api_base_url // "") + " " + (($provider.capabilities // []) | map(.baseUrl // "") | join(" ")))
     | contains($m.host))
  end;'

cp "$TMP/config.json" "$TMP/config.next.json"
synced_platforms=()
for platform in "${PLATFORMS[@]}"; do
  tool="$SCRIPT_DIR/get-free-models-$platform.sh"
  metadata="$TMP/meta-$platform.json"
  ids="$TMP/ids-$platform.json"
  sizes="$TMP/sizes-$platform.json"
  credentials="$TMP/credentials-$platform.json"
  platform_metadata "$platform" > "$metadata"
  printf '\n'
  info "$platform: каталог через ${tool##*/}"
  if jq -e '.local == true' "$metadata" >/dev/null; then
    if "$tool" --format json-ids > "$ids"; then
      jq -r '.[]' "$ids"
    else
      status=$?
      if [[ -z "$PLATFORM_LIST" && "$status" == 3 ]]; then
        warn "$platform: пропускаю недоступный или пустой локальный каталог"
        continue
      fi
      die "$platform: не удалось получить локальный каталог"
    fi
    printf '{}\n' > "$sizes"
  else
    "$tool" --format table
    "$tool" --format json-ids --sort total,active,ctx > "$ids"
    "$tool" --format sizes > "$sizes" 2> "$TMP/sizes-$platform.stderr"
  fi
  jq -e 'type == "array" and length > 0 and all(.[]; type == "string" and length > 0)' "$ids" >/dev/null \
    || die "$platform: json-ids не содержит непустой массив"
  jq -e 'type == "object"' "$sizes" >/dev/null || die "$platform: sizes не является JSON-объектом"
  collect_credentials "$platform" "$metadata" "$credentials"
  jq --slurpfile meta "$metadata" --slurpfile ids "$ids" --slurpfile pool "$credentials" "$provider_match"'
    ($meta[0]) as $m | ($ids[0]) as $models | ($pool[0]) as $credentials
    | ("env-free-models-" + $m.platform + "-") as $managed_prefix
    | def capability($base):
        {baseUrl:$base,endpoint:($base + "/chat/completions"),source:"configured",type:"openai_chat_completions"};
    def reconcile($provider):
        (if $m.local and ($m.override_url | not) then
          ($provider.api_base_url // $provider.baseUrl // $m.base_url | sub("/+$"; "") | sub("/v1$"; "") + "/v1")
        else $m.base_url end) as $base
        | capability($base) as $chat
        | $provider
        | .api_base_url = $base
        | .id = (.id // $m.platform)
        | .name = (.name // $m.name)
        | .type = (if $m.local then $chat.type else (.type // $chat.type) end)
        | .capabilities = (if $m.local then [$chat] + [(.capabilities // [])[] | select(.type != $chat.type)]
                           elif ((.capabilities // []) | length) > 0 then .capabilities else [$chat] end)
        | .models = $models
        | if $m.local and ((.api_key // "") == "") and ((.credentials // []) | length) == 0
          then .api_key = "local-no-auth" else . end
        | if ($credentials | length) > 0 then
            .credentials = (((.credentials // []) | map(select(
              ((.id // "") | startswith($managed_prefix) | not)
              and (if $m.platform == "openrouter" then ((.id // "") | startswith("env-openrouter-") | not) else true end)
            ))) + $credentials)
            | .api_key = $credentials[0].api_key
          else . end;
    [.Providers | to_entries[] | select(matches(.value; $m)) | .key] as $matches
    | if $m.local and ($matches | length) > 1 then error("ambiguous local provider") else . end
    | $matches[0] as $index
    | if $index == null then
        .Providers += [reconcile({api_base_url:$m.base_url,id:$m.platform,models:[],name:$m.name,type:"openai_chat_completions"})]
      else .Providers[$index] = reconcile(.Providers[$index]) end
  ' "$TMP/config.next.json" > "$TMP/config.updated.json"
  mv "$TMP/config.updated.json" "$TMP/config.next.json"
  synced_platforms+=("$platform")
  info "$platform: моделей $(jq 'length' "$ids")"
done

if (( ${#synced_platforms[@]} == 0 )); then
  info 'Нет доступных платформ для обновления'
  exit 0
fi

verify_models() {
  local config="$1" platform actual expected
  for platform in "${synced_platforms[@]}"; do
    expected="$(jq -c . "$TMP/ids-$platform.json")"
    actual="$(jq -c --slurpfile meta "$TMP/meta-$platform.json" "$provider_match"'
      [$meta[0] as $m | .Providers[] | select(matches(.; $m)) | .models][0]
    ' "$config")"
    [[ "$actual" == "$expected" ]] || die "$platform: список моделей не совпал с discovery-выводом"
  done
}

jq -e 'type == "object" and (.Providers | type) == "array" and all(.Providers[]; (.models | type) == "array")' \
  "$TMP/config.next.json" >/dev/null || die "после агрегации получился некорректный конфиг"
verify_models "$TMP/config.next.json"

mkdir -p "$BACKUP_DIR"
backup="$BACKUP_DIR/config-$(date +%Y%m%d-%H%M%S).json"
cp "$TMP/config.json" "$backup"
info "Бэкап конфига: $backup"
if [[ -n "$LOCAL_CONFIG_INPUT" ]]; then
  [[ -n "$LOCAL_CONFIG_OUTPUT" ]] || die "в local config mode требуется CCR_CONFIG_OUTPUT"
  cp "$TMP/config.next.json" "$LOCAL_CONFIG_OUTPUT"
  info "Локальный результат: $LOCAL_CONFIG_OUTPUT"
  exit 0
fi
if [[ "$DRY_RUN" == "1" ]]; then
  info "Dry-run: конфиг не сохранён, сервис не перезапущен"
  exit 0
fi

info "Сохраняю агрегированный конфиг одним RPC"
ccr_rpc saveConfig "$TMP/config.next.json" > "$TMP/rpc-save.json" || die "saveConfig не выполнился (бэкап: $backup)"
jq -e '.ok == true' "$TMP/rpc-save.json" >/dev/null || die "saveConfig вернул ошибку (бэкап: $backup)"
ccr_rpc getConfig > "$TMP/rpc-verify.json" || die "проверочный getConfig не выполнился"
jq -e '.value' "$TMP/rpc-verify.json" > "$TMP/config.saved.json" || die "проверочный getConfig не вернул value"
verify_models "$TMP/config.saved.json"
if [[ "$RESTART_MODE" == gateway ]]; then
  info 'Перезапускаю активный шлюз CCR через RPC'
  ccr_rpc restartGateway > "$TMP/rpc-restart.json" || die "restartGateway не выполнился (бэкап: $backup)"
  jq -e '.ok == true' "$TMP/rpc-restart.json" >/dev/null || die "CCR не подтвердил запуск шлюза (бэкап: $backup)"
else
  info "Перезапускаю $COMPOSE_SERVICE один раз"
  docker compose restart "$COMPOSE_SERVICE"
  docker compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}' "$COMPOSE_SERVICE"
fi
wait_for_ccr || die "после restart $CCR_URL не отвечает (бэкап: $backup)"
printf '\n'
info "Готово. Веб-интерфейс: $CCR_URL/"
