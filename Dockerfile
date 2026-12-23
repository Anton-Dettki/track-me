FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080 FLIGHT_USAGE_FILE=/data/flight-usage.json TRAFFIC_FILE=/data/traffic.json
# Stay well inside a 256 MB machine.
ENV NODE_OPTIONS=--max-old-space-size=160
COPY package.json *.js ./
COPY public ./public
EXPOSE 8080
# A new volume belongs to root, so hand it over and then run the app without root rights.
CMD ["sh", "-c", "mkdir -p /data && chown node:node /data && exec setpriv --reuid=node --regid=node --init-groups node server.js"]
