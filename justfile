set windows-shell := ["pwsh", "-NoProfile", "-Command"]

# Install the published Linux factory.
[linux]
install:
    bash scripts/install-sympp-release.sh

# Check clients and the board without building the factory.
[linux]
test:
    make clients board service

[macos]
test:
    make clients board

[windows]
test:
    node scripts/package-portable-skills.mjs --check
    node --test integrations/herdr-next/*.test.mjs packages/sympp/tests/launcher/*.test.js
    npm --prefix assets run quality
    npm --prefix assets test
