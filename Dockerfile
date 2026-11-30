FROM node:22-alpine AS builder
WORKDIR /app
ENV npm_config_onnxruntime_node_install_cuda=skip \
    ONNXRUNTIME_NODE_INSTALL_CUDA=skip
COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV npm_config_onnxruntime_node_install_cuda=skip \
    ONNXRUNTIME_NODE_INSTALL_CUDA=skip
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=builder /app/dist ./dist

# Cloud Run injecta PORT; Express lo lee desde process.env.PORT.
EXPOSE 8080
CMD ["node", "dist/index.js"]
