#!/usr/bin/env bash
# Каталог и отдельный импорт Codex OAuth через штатные RPC роутера.
set -Eeuo pipefail
set +x
umask 077

die() { printf 'Ошибка: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: get-models-openai-codex.sh [--format table|json|ids|json-ids|sizes] [--apply]

По умолчанию выводит каталог Codex без изменений в CCR.
--apply добавляет Codex API через штатный OAuth-импорт или обновляет его модели.

CCR_URL             адрес управления CCR, по умолчанию http://127.0.0.1:3458
CCR_WEB_AUTH_TOKEN  токен управления CCR, обязателен
EOF
}

format=table
apply=0
while (( $# )); do
  case "$1" in
    --format) (( $# >= 2 )) || die '--format требует значение'; format="$2"; shift 2 ;;
    --format=*) format="${1#*=}"; shift ;;
    --apply) apply=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die 'неизвестный параметр. См. --help' ;;
  esac
done
case "$format" in
  table|json|ids|json-ids|sizes) ;;
  *) die 'допустимые форматы: table, json, ids, json-ids, sizes' ;;
esac

for command in curl jq; do
  command -v "$command" >/dev/null || die "команда $command недоступна"
done
[[ -n "${CCR_WEB_AUTH_TOKEN:-}" ]] || die 'задайте CCR_WEB_AUTH_TOKEN'
[[ "$CCR_WEB_AUTH_TOKEN" != *$'\r'* && "$CCR_WEB_AUTH_TOKEN" != *$'\n'* ]] || die 'некорректный токен управления CCR'
url="${CCR_URL:-http://127.0.0.1:3458}"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/ccr-codex-models.XXXXXX")"
cleanup() { find "$tmp" -depth -delete; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
printf 'x-ccr-web-auth: %s\ncontent-type: application/json\n' "$CCR_WEB_AUTH_TOKEN" > "$tmp/headers"
unset CCR_WEB_AUTH_TOKEN

rpc() {
  local method="$1" request="$2" output="$3"
  curl --disable -fsS --connect-timeout 5 --max-time 60 \
    --header "@$tmp/headers" --data-binary "@$request" "${url%/}/api/ccr/rpc" > "$tmp/response" \
    || die "CCR не выполнил $method"
  jq -e 'select(.ok == true and has("value")) | .value' "$tmp/response" > "$output" 2>/dev/null \
    || die "CCR отклонил $method"
}

printf '{"method":"getLocalAgentProviderCandidates","args":[]}\n' > "$tmp/request"
rpc getLocalAgentProviderCandidates "$tmp/request" "$tmp/candidates"
jq -e '
  [.[] | select(.kind == "codex" and .importable == true)] | select(length == 1) | .[0]
  | select(.id | type == "string" and length > 0)
' "$tmp/candidates" > "$tmp/candidate" 2>/dev/null \
  || die 'CCR не вернул единственного авторизованного кандидата Codex. Проверьте доступ к .codex/auth.json'
codex_id="$(jq -r '.id' "$tmp/candidate")"

if (( apply )); then
  jq -e 'all(.name, .protocol, .baseUrl; type == "string" and length > 0)' "$tmp/candidate" >/dev/null \
    || die 'CCR не вернул реквизиты провайдера Codex. Обновите CCR'
  codex_name="$(jq -r '.name' "$tmp/candidate")"
  codex_protocol="$(jq -r '.protocol' "$tmp/candidate")"
  codex_url="$(jq -r '.baseUrl | sub("/+$"; "")' "$tmp/candidate")"
  printf '{"method":"getConfig","args":[]}\n' > "$tmp/request"
  rpc getConfig "$tmp/request" "$tmp/config"
  jq -e --arg url "$codex_url" --arg protocol "$codex_protocol" '
    select(.Providers | type == "array")
    | [.Providers | to_entries[] | select(
        ((.value.api_base_url // .value.baseUrl // "") | sub("/+$"; "")) == $url
        and (.value.type // .value.protocol) == $protocol
      )]
  ' "$tmp/config" > "$tmp/matches" 2>/dev/null || die 'не удалось разобрать список провайдеров CCR'
  count="$(jq 'length' "$tmp/matches")"
  (( count <= 1 )) || die 'в CCR найдено несколько провайдеров Codex, обновление неоднозначно'
else
  count=0
fi

if (( apply && count == 0 )); then
  jq -e '
    [.Providers[] | .name, ((.id // .name) + "::" + (.type // .protocol // ""))] as $bindings
    | any(.providerPlugins[]? | objects;
        .codexOauth.required == true and (.providerName as $binding | $bindings | index($binding) != null))
    | not
  ' "$tmp/config" >/dev/null 2>&1 || die 'в CCR уже есть OAuth-провайдер Codex с другими реквизитами. Требуется миграция'
  jq -c --arg id "$codex_id" --arg name "$codex_name" '
    [.Providers[] | select(.id == $id or .name == $name)] as $conflicts
    | if ($conflicts | length) > 0 then error("provider id or name in use")
      else {method:"importLocalAgentProvider",args:[{id:$id,providerNames:[.Providers[].name],forceRefresh:true}]} end
  ' "$tmp/config" > "$tmp/request" 2>/dev/null || die 'имя или id из кандидата Codex уже используется провайдером с другими реквизитами'
  rpc importLocalAgentProvider "$tmp/request" "$tmp/import"
  jq -e '.catalogSource == "upstream"' "$tmp/import" >/dev/null \
    || die 'CCR не подтвердил получение каталога напрямую от Codex'
  jq -e --arg name "$codex_name" --arg protocol "$codex_protocol" --arg url "$codex_url" '
    .provider | select(.name == $name and .protocol == $protocol and (.baseUrl | sub("/+$"; "")) == $url)
  ' "$tmp/import" > "$tmp/catalog" 2>/dev/null || die 'CCR вернул неожиданные параметры OAuth-провайдера Codex'
else
  jq -nc --arg id "$codex_id" --argjson apply "$apply" \
    '{method:"probeLocalAgentProvider",args:[{id:$id,forceRefresh:($apply == 1)}]}' > "$tmp/request"
  rpc probeLocalAgentProvider "$tmp/request" "$tmp/probe"
  if (( apply )); then
    jq -e '.catalogSource == "upstream"' "$tmp/probe" >/dev/null \
      || die 'CCR не подтвердил получение каталога напрямую от Codex'
  fi
  jq -e '.candidate' "$tmp/probe" > "$tmp/catalog" 2>/dev/null || die 'CCR вернул пустой каталог Codex'
fi

jq -e '
  select(.models | type == "array" and length > 0 and all(.[]; type == "string" and length > 0))
  | {models:(.models | reduce .[] as $model ([]; if index($model) == null then . + [$model] else . end)),
     modelDisplayNames:(.modelDisplayNames // {}),modelMetadata:(.modelMetadata // {})}
' "$tmp/catalog" > "$tmp/models" 2>/dev/null || die 'в каталоге Codex нет моделей'

if (( apply )); then
  if (( count == 0 )); then
    jq -e --arg id "$codex_id" --arg protocol "$codex_protocol" --slurpfile models "$tmp/models" --slurpfile imported "$tmp/import" '
      $imported[0] as $entry | $entry.provider as $provider
      | ($entry.providerPlugins
        | if length == 2 and all(.[]; .codexOauth.required == true and (.codexOauth.accessToken or .codexOauth.refreshToken))
          then . else error("OAuth templates missing") end
        | map(.key |= sub("__CCR_PROVIDER_NAME_SLUG__"; $id)
            | .providerName |= (if . == "__CCR_PROVIDER_INTERNAL_NAME__" then $id + "::" + $protocol
                                elif . == "__CCR_PROVIDER_NAME__" then $provider.name
                                else error("unexpected provider template") end))) as $plugins
      | [.providerPlugins[]? | objects | .key] as $keys
      | if any($plugins[]; .key as $key | $keys | index($key) != null) then error("plugin key already in use") else . end
      | .Providers += [({id:$id,name:$provider.name,type:$protocol,api_base_url:$provider.baseUrl,
                        api_key:$provider.apiKey,account:$provider.account,
                        capabilities:[{type:$protocol,baseUrl:$provider.baseUrl,source:"configured"}]} + $models[0])]
      | .providerPlugins = ((.providerPlugins // []) + $plugins)
      | .preferredProvider = (if (.preferredProvider // "") == "" then $provider.name else .preferredProvider end)
    ' "$tmp/config" > "$tmp/next" 2>/dev/null || die 'не удалось собрать конфигурацию Codex OAuth'
  else
    jq -e --arg protocol "$codex_protocol" --slurpfile matches "$tmp/matches" --slurpfile models "$tmp/models" '
      $matches[0][0] as $match
      | ($match.value.id // $match.value.name) as $identity
      | if any((.providerPlugins // [])[] | objects; .codexOauth.required == true and
               (.providerName == $match.value.name or .providerName == ($identity + "::" + $protocol)))
        then .Providers[$match.key] += $models[0]
        else error("saved provider has no Codex OAuth plugin") end
    ' "$tmp/config" > "$tmp/next" 2>/dev/null || die 'существующий провайдер Codex не привязан к OAuth'
  fi

  if ! jq -e --slurpfile next "$tmp/next" '. == $next[0]' "$tmp/config" >/dev/null; then
    jq -c '{method:"saveConfig",args:[.,{applyProfile:false}]}' "$tmp/next" > "$tmp/request"
    rpc saveConfig "$tmp/request" "$tmp/saved"
    jq -e --arg url "$codex_url" --slurpfile models "$tmp/models" '
      any(.Providers[];
          ((.api_base_url // .baseUrl // "") | sub("/+$"; "")) == $url and .models == $models[0].models)
    ' "$tmp/saved" >/dev/null 2>&1 || die 'CCR не подтвердил сохранение каталога Codex'
  fi
fi

case "$format" in
  json) cat "$tmp/models" ;;
  json-ids) jq -c '.models' "$tmp/models" ;;
  ids) jq -r '.models[]' "$tmp/models" ;;
  sizes) jq '(.modelMetadata // {}) | with_entries(select(.value.contextWindow | type == "number") | .value = {ctx:.value.contextWindow})' "$tmp/models" ;;
  table) jq -r '"MODEL\tCONTEXT", (.modelMetadata as $meta | .models[] | [., ($meta[.].contextWindow // "-")] | @tsv)' "$tmp/models" ;;
esac
