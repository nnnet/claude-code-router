import json
from pathlib import Path
import os
import shutil
import subprocess
import sys
import tempfile
import time

source = Path(sys.argv[1])
output = Path(sys.argv[2])
sha = sys.argv[3]
commands = {
    "install": "ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci",
    "bdd": "$(MAKE) -f Makefile -j1 bdd",
    "acceptance-redundancy": "$(MAKE) -f Makefile -j1 acceptance-redundancy",
    "openspec-validate": "npx --yes --package=@fission-ai/openspec@1.11.0 -c 'make -f Makefile -j1 openspec-validate'",
    "typecheck": "npm run typecheck",
    "build-core-tests": "node build/test.mjs core",
    "test-profile-launch-paths": "node --test --test-concurrency=1 --test-reporter=tap .test-dist/core/test/unit/profiles/profile-launch-core.test.js .test-dist/core/test/unit/agents/claude-code-config-home.test.js",
    "test-profile-service": "node --test --test-concurrency=1 --test-reporter=tap .test-dist/core/test/integration/profiles/profile-service.test.js",
    "test-upstream-executor": "node --test --test-concurrency=1 --test-reporter=tap .test-dist/core/test/unit/gateway/upstream-executor.test.js",
    "test-stream-terminal": "node --test --test-concurrency=1 --test-reporter=tap .test-dist/core/test/unit/gateway/stream-terminal-error-frame.test.js",
    "test-stream-fallback-config": "node --test --test-concurrency=1 --test-reporter=tap .test-dist/core/test/unit/config/config-stream-fallback.test.js",
    "test-request-log-store": "NODE_OPTIONS=--max-semi-space-size=4 node --test --test-concurrency=1 --test-reporter=tap .test-dist/core/test/integration/observability/request-log-store.test.js",

}
output.mkdir(parents=True, exist_ok=True)
completed = []
status = 1
started = time.monotonic()
try:
    actual = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip()
    if actual != sha:
        raise ValueError(f"Expected {sha}, got {actual}")
    rules = "".join(f".PHONY: {target}\n{target}:\n\t@{command}\n" for target, command in commands.items())
    with tempfile.TemporaryDirectory(prefix="ccr-validation-") as paths:
        env = os.environ | {"CCR_INTERNAL_HOME_DIR": paths, "CCR_INTERNAL_APP_DATA_DIR": f"{paths}/app-data", "CCR_INTERNAL_USER_DATA_DIR": f"{paths}/user-data"}
        for target in commands:
            log = output / f"{target}.log"
            start = time.monotonic()
            with log.open("w") as stream:
                result = subprocess.run(["make", "-f", "-", "-j1", target], cwd=source, env=env, input=rules, text=True, stdout=stream, stderr=subprocess.STDOUT)
            code = result.returncode
            completed.append({"check": target, "exit_code": code, "duration_s": round(time.monotonic() - start, 3), "log": log.name, "worker": os.environ.get("RUNNER_NAME", "local")})
            print(json.dumps(completed[-1]), flush=True)
            if code:
                print("\n".join(log.read_text().splitlines()[-35:]), flush=True)
                raise SystemExit(code)
    status = 0
finally:
    rollout = source / "test-results" / "bdd" / "upstream-sse-fallback"
    if rollout.is_dir():
        shutil.copytree(rollout, output / "rollout")
    receipt = {"sha": sha, "phase": "test", "required": list(commands), "completed": completed, "exit_code": status if not completed else completed[-1]["exit_code"] or status, "duration_s": round(time.monotonic() - started, 3)}
    (output / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
