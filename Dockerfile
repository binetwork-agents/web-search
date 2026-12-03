FROM node:22-alpine
ENV NODE_ENV=production MCP_HOST=0.0.0.0 MCP_PORT=3126
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.mjs read-page.mjs search.mjs ./
USER node
EXPOSE 3126
CMD ["node","server.mjs"]
