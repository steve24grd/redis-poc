FROM oven/bun:1

WORKDIR /app
COPY package.json tsconfig.json ./
RUN bun install
COPY src ./src

ENV HTTP_HOST=0.0.0.0
ENV HTTP_PORT=3000
CMD ["bun", "run", "start"]
