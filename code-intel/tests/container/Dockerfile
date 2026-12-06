FROM debian:bookworm@sha256:268fb24c39bca92d326dd83ea3abebe4a3f7751c804ffef23bb6d857dd343ff8
COPY runtime /runtime
RUN tar -xzf /runtime/node-linux-x64-24.14.0.tgz -C /usr/local --strip-components=1 \
    && mkdir -p /usr/local/lib/node_modules/npm \
    && tar -xzf /runtime/npm-11.9.0.tgz -C /usr/local/lib/node_modules/npm --strip-components=1 \
    && ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && node --version && npm --version && rm -rf /runtime
WORKDIR /deps
COPY plugin/tests/container/package.json plugin/tests/container/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY host /host
COPY plugin /plugin
ENV CODE_INTEL_HOST_ROOT=/host \
    CODE_INTEL_TEST_DEPS=/deps \
    CODE_INTEL_HOST_BUNDLE_DIR=/harness \
    CODE_INTEL_HOST_RUNNER=/harness/runner.mjs \
    CODE_INTEL_REAL_LSP_ENTRY=/deps/node_modules/typescript-language-server/lib/cli.mjs \
    CODE_INTEL_REQUIRE_ISOLATED=1 \
    TEMP=/work/tmp TMP=/work/tmp TMPDIR=/work/tmp \
    HOME=/work/home XDG_CACHE_HOME=/work/cache \
    JITI_CACHE_DIR=/work/cache/jiti PI_DESKTOP_DATA_DIR=/work/pi-data
RUN node /plugin/scripts/build-host.mjs && mkdir -p /work/tmp /work/home /work/cache /work/pi-data
WORKDIR /plugin
CMD ["node", "scripts/container-entry.mjs", "test"]
