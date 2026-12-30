SHELL := /bin/bash
BLOOD ?= blood
ASSETS := ../elixir/assets
ARCHIVE := bin/sympp-linux-x86_64.tar.gz

.PHONY: build dev check test fetch assets release

build: fetch
	mkdir -p bin
	$(BLOOD) --frozen build sympp.main --release -o bin/sympp

dev: fetch
	mkdir -p bin
	$(BLOOD) --frozen build sympp.main --dev -o bin/sympp

check: fetch
	$(BLOOD) --frozen check
	$(BLOOD) --frozen lint

# Tests must not inherit an installed ledger, credentials or terminal handles.
test: fetch
	@set -eu; home=$$(mktemp -d); trap 'rm -rf -- "$$home"' EXIT; \
	compiler=$$(command -v "$(BLOOD)"); \
	env -i HOME="$$home" XDG_CACHE_HOME="$${XDG_CACHE_HOME:-$$HOME/.cache}" \
		LANG=C.UTF-8 PATH=/usr/bin:/bin BLOOD_TOOLCHAIN=local \
		BLOOD_CC="$${BLOOD_CC:-$$(command -v clang)}" \
		$${BLOOD_DB:+"BLOOD_DB=$$BLOOD_DB"} $${BLOOD_JOBS:+"BLOOD_JOBS=$$BLOOD_JOBS"} \
		$${CPATH:+"CPATH=$$CPATH"} $${LIBRARY_PATH:+"LIBRARY_PATH=$$LIBRARY_PATH"} \
		"$$compiler" --frozen test --engine native --release

# A fresh installation needs provenance receipts before --frozen can run.
fetch:
	@before=$$(sha256sum package.lock) && $(BLOOD) pkg fetch && echo "$$before" | sha256sum -c -

assets:
	npm --prefix $(ASSETS) ci --ignore-scripts --no-audit --no-fund
	npm --prefix $(ASSETS) run build

# Keep the same paths as a checkout. Source identity survives relocation
# without running Git in the working directory of a client.
release: fetch assets
	mkdir -p bin/metadata/blood
	@flags=(); \
	if [[ $$(uname -s) == Linux ]] && cc=$$(command -v "$${BLOOD_CC:-clang}") && \
		[[ -x "$$(dirname "$$(readlink -f "$$cc")")/ld.lld" ]]; then \
		flags=(--lto thin); \
	fi; \
	set -x; $(BLOOD) --frozen build sympp.main --release "$${flags[@]}" -o bin/sympp
	git rev-parse --verify HEAD >bin/metadata/blood/SOURCE_REVISION
	tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$$(git log -1 --format=%ct)" \
		-czf $(ARCHIVE) -C .. blood/bin/sympp elixir/priv/static \
		-C blood/bin/metadata blood/SOURCE_REVISION
	cd $(dir $(ARCHIVE)) && sha256sum $(notdir $(ARCHIVE)) > $(notdir $(ARCHIVE)).sha256
