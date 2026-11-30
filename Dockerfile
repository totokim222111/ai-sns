FROM node:22-alpine
WORKDIR /srv
RUN mkdir -p /srv/data && chown node:node /srv/data
COPY server/ ./server/
COPY shared/ ./shared/
COPY public/ ./public/
ENV AISNS_DATA_DIR=/srv/data
USER node
EXPOSE 8080 8081
VOLUME ["/srv/data"]
CMD ["node", "/srv/server/server.mjs"]
