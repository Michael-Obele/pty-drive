FROM oven/bun:1

# git is needed by common CLI installers (e.g. shadcn/volta/nvm add-ons); procps provides ps for debugging.
RUN apt-get update && apt-get install -y --no-install-recommends git procps && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY src ./src

# oven/bun ships a bun user; create it only if absent.
RUN id bun >/dev/null 2>&1 || (groupadd --gid 1000 bun && useradd --uid 1000 --gid bun --create-home bun)
RUN mkdir -p /workspace && chown bun:bun /workspace && chown -R bun:bun /app
USER bun

ENV HOST=0.0.0.0 PORT=7331
EXPOSE 7331

ENTRYPOINT ["bun", "src/http.ts"]
