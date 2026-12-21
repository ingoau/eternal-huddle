FROM oven/bun:1.4.5-debian AS media

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-inter \
    && rm -rf /var/lib/apt/lists/*

FROM media
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY tsconfig.json ./
COPY src ./src
RUN mkdir data && chown bun:bun data

USER bun
VOLUME ["/app/data"]
CMD ["bun", "run", "src/index.ts"]
