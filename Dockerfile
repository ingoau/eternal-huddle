FROM oven/bun:1.4.5-debian

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY tsconfig.json ./
COPY src ./src
RUN mkdir data && chown bun:bun data

USER bun
VOLUME ["/app/data"]
CMD ["bun", "run", "src/index.ts"]
