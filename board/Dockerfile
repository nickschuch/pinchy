# No npm dependencies: Node 22+ ships WebSocket and everything else the
# board needs.
FROM node:24-alpine

WORKDIR /app
COPY server.mjs ./
COPY public ./public

USER node
ENV PORT=3774
EXPOSE 3774

CMD ["node", "server.mjs"]
