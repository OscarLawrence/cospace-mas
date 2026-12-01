FROM node:24-bookworm-slim AS node-runtime
FROM oven/bun:1-debian AS bun-runtime

FROM ubuntu:24.04

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        bash-completion build-essential ca-certificates curl fd-find git jq \
        less nano openssh-client pkg-config python3 python3-pip python3-venv \
        ripgrep unzip vim-tiny wget xz-utils zip \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && rm -rf /var/lib/apt/lists/*

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s bun /usr/local/bin/bunx

ARG DEV_UID=1000
ARG DEV_GID=1000
RUN test "$DEV_UID" -gt 0 && test "$DEV_GID" -gt 0 \
    && if id ubuntu >/dev/null 2>&1; then userdel -r ubuntu; fi \
    && if ! getent group "$DEV_GID" >/dev/null; then groupadd --gid "$DEV_GID" dev; fi \
    && useradd --uid "$DEV_UID" --gid "$DEV_GID" --create-home --shell /bin/bash dev \
    && install -d -o dev -g "$DEV_GID" /opt/harnesses /workspace /workspace/node_modules

ENV HOME=/home/dev \
    LANG=C.UTF-8
ENV PATH="/opt/harnesses/node_modules/.bin:/home/dev/.local/bin:${PATH}"

USER dev
WORKDIR /opt/harnesses

# OpenCode is always installed. Select other harnesses by name at build time.
ARG EXTRA_HARNESSES=""
RUN set -ef; \
    set -- opencode-ai; \
    for harness in $EXTRA_HARNESSES; do \
        case "$harness" in \
            gemini) set -- "$@" @google/gemini-cli ;; \
            qwen)   set -- "$@" @qwen-code/qwen-code ;; \
            claude) set -- "$@" @anthropic-ai/claude-code @agentclientprotocol/claude-agent-acp ;; \
            codex)  set -- "$@" @openai/codex @agentclientprotocol/codex-acp ;; \
            kilo)   set -- "$@" @kilocode/cli ;; \
            *) printf 'Unknown harness: %s (choose gemini, qwen, claude, codex, or kilo)\n' "$harness" >&2; exit 1 ;; \
        esac; \
    done; \
    bun add --trust "$@"; \
    bun pm cache rm

WORKDIR /workspace
CMD ["bash"]
