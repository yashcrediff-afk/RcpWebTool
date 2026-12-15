FROM node:22-alpine
WORKDIR /app
COPY index.html login.html styles.css server.js ./
COPY js ./js
COPY vendor ./vendor
ENV RCP_MODE=hosted PORT=4173 RCP_TRUST_PROXY=1 NODE_ENV=production
USER node
EXPOSE 4173
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:4173/healthz || exit 1
CMD ["node", "server.js"]
