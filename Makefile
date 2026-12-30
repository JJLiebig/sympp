.PHONY: all setup board demo clients service native build release

all: board clients service native
	npm --prefix assets run build

setup:
	$(MAKE) -C blood board-deps

board: setup
	npm --prefix assets run quality
	npm --prefix assets test

demo: setup
	npm --prefix assets run dev:demo -- --host 0.0.0.0

clients:
	node scripts/package-portable-skills.mjs --check
	node --test integrations/herdr-next/*.test.mjs packages/sympp/tests/launcher/*.test.js

native:
	$(MAKE) -C blood check test

service:
	node --test scripts/tests/linux-service-install.test.js

build release:
	$(MAKE) -C blood $@
