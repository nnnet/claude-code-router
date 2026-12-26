.DEFAULT_GOAL := bdd

bdd_suites := provider-free-model-scripts free-model-refresh upstream-sse openai-codex
smoke_suites := provider-free-models openai-codex
suite_args := $(sort $(bdd_suites) $(smoke_suites))
gates := acceptance-redundancy spec-coverage openspec-validate
requested_suites := $(filter $(suite_args),$(MAKECMDGOALS))
requested_commands := $(filter bdd smoke,$(MAKECMDGOALS))

ifneq ($(requested_suites),)
ifneq ($(words $(requested_commands)),1)
$(error Specify suite arguments with exactly one of bdd or smoke)
endif
allowed_suites := $($(requested_commands)_suites)
ifneq ($(filter-out $(allowed_suites),$(requested_suites)),)
$(error Unsupported suite for $(requested_commands): $(filter-out $(allowed_suites),$(requested_suites)))
endif
endif

ifneq ($(filter smoke,$(MAKECMDGOALS)),)
ifneq ($(words $(requested_suites)),1)
$(error Usage: make smoke SUITE, where SUITE is one of $(smoke_suites))
endif
endif

selected_bdd := $(if $(requested_suites),$(requested_suites),$(bdd_suites))

.PHONY: bdd smoke build $(suite_args) $(gates)

bdd: $(if $(filter upstream-sse,$(selected_bdd)),build)
ifneq ($(filter provider-free-model-scripts,$(selected_bdd)),)
	@./bdd/steps/provider-free-model-scripts.sh
endif
ifneq ($(filter free-model-refresh,$(selected_bdd)),)
	@./bdd/steps/free-model-refresh.sh
endif
ifneq ($(filter upstream-sse,$(selected_bdd)),)
	@node bdd/steps/upstream-sse-fallback.mjs
endif
ifneq ($(filter openai-codex,$(selected_bdd)),)
	@node bdd/steps/openai-codex.mjs
endif

build:
	@node --input-type=module -e 'import { buildCoreServer } from "./build/esbuild.config.mjs"; await buildCoreServer();'

smoke: $(if $(filter openai-codex,$(requested_suites)),build)
ifeq ($(requested_suites),openai-codex)
	@node tests/system/openai-codex-live.mjs
else ifeq ($(requested_suites),provider-free-models)
	@./bdd/steps/provider-free-models-live-smoke.sh
endif

provider-free-model-scripts free-model-refresh upstream-sse openai-codex provider-free-models:

acceptance-redundancy:
	@./bdd/steps/check-redundancy.sh

spec-coverage:
	@agent-ops spec-coverage .

openspec-validate:
	@openspec validate --all --strict

# One-copy release control; legacy ingress requires separately approved migration.
MODE ?= plan
SLOT ?= blue
ENV_SOURCE ?= live
VERIFY_KEY_FILE ?= $(abspath ../../ORCHESTRA/company-brain/.secrets/ordinary-provider/ccr.key)
RECEIPT ?= .tmp/release-ccr/ccr-release-source.json

.PHONY: deploy-release
deploy-release:
	@node scripts/deploy-release.mjs --mode "$(MODE)" --slot "$(SLOT)" --receipt "$(RECEIPT)" --env-source "$(ENV_SOURCE)" --release-env "$(ENV_FILE)" --verify-key-file "$(VERIFY_KEY_FILE)" --confirm "$(CONFIRM)" --maintenance "$(MAINTENANCE)"
