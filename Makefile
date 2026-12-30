export PATH := /opt/homebrew/opt/openssl@3/bin:$(PATH)

.PHONY: up down doctor access test test-e2e test-resilience idle-phones phone operator mic
up:
	@scripts/up

down:
	@scripts/down

doctor:
	@scripts/doctor

access:
	@scripts/access

phone:
	@tests/e2e/phone --number 1001

mic:
	@tests/e2e/phone --number 1001 --mic

operator:
	@tests/e2e/phone --number 1002

test:
	pnpm install --frozen-lockfile
	pnpm --filter @ayerf/ui build
	pnpm test
	cd apps/telephony && go vet ./... && go test -race ./...
	apps/voice-worker/test
	python3 -m unittest discover -s tests/load
	helm lint infra/helm/ayerf
	helm lint infra/observability
	@if [ "$$(uname -sm)" = "Darwin arm64" ]; then cd infra/inference && uv run --frozen python -m unittest test_services; fi

idle-phones:
	@if pgrep -x linphone-test >/dev/null; then echo "Stop the local test phones first." >&2; exit 1; fi
	@scripts/idle

test-e2e: idle-phones doctor
	tests/e2e/echo
	tests/e2e/negative
	tests/e2e/conversation

test-resilience: idle-phones doctor
	tests/resilience/dial
	tests/resilience/links
	tests/resilience/drain
	tests/resilience/recovery
	tests/resilience/queue
