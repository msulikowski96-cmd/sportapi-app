FROM node:20-slim
WORKDIR /app
COPY package.json ./
COPY server.js index.html sw.js manifest.webmanifest icon.svg icon-192.png icon-512.png fs-seed.json fmv-values.json ./
ENV NODE_ENV=production
# Cloud Run ustawia PORT (domyslnie 8080); server.js go czyta
USER node
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
