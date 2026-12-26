.DEFAULT_GOAL := deploy-release

# One-copy release control; legacy ingress requires separately approved migration.
MODE ?= plan
SLOT ?= blue
ENV_SOURCE ?= live
VERIFY_KEY_FILE ?= $(abspath ../../ORCHESTRA/company-brain/.secrets/ordinary-provider/ccr.key)
RECEIPT ?= .tmp/release-ccr/ccr-release-source.json

.PHONY: deploy-release
deploy-release:
	@node scripts/deploy-release.mjs --mode "$(MODE)" --slot "$(SLOT)" --receipt "$(RECEIPT)" --env-source "$(ENV_SOURCE)" --release-env "$(ENV_FILE)" --verify-key-file "$(VERIFY_KEY_FILE)" --confirm "$(CONFIRM)" --maintenance "$(MAINTENANCE)"
