FROM node:24-slim AS build
WORKDIR /app
COPY package.json tsconfig.json ./
COPY agent-server/package*.json ./agent-server/
COPY annotation-server/package*.json ./annotation-server/
COPY bridge/package*.json ./bridge/
RUN npm run setup
COPY . .
RUN npm run typecheck && npm test
RUN npm --prefix agent-server prune --omit=dev && npm --prefix annotation-server prune --omit=dev && npm --prefix bridge prune --omit=dev
RUN chmod -R a+rX /app

FROM node:24-slim
ARG VERSION
LABEL org.opencontainers.image.revision=$VERSION
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 DATA_DIR=/app/data TMPDIR=/app/data/runtime
WORKDIR /app
COPY --from=build /app/package.json /app/*.ts ./
COPY --from=build /app/agent-server ./agent-server
COPY --from=build /app/annotation-server ./annotation-server
COPY --from=build /app/bridge ./bridge
RUN mkdir -p /app/data/runtime && chown -R node:node /app/data
USER node
RUN node --input-type=module -e "await import('./main.ts')"
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then(r=>process.exit(r.ok?0:1))"
CMD ["node", "main.ts"]
