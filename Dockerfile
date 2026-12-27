FROM node:22-alpine
ENV NODE_ENV=production
ENV DATA_DIR=/data
WORKDIR /app
COPY package.json server.js app.js index.html ./
RUN mkdir -p /data/uploads && chown -R node:node /app /data
USER node
EXPOSE 3000
VOLUME ["/data"]
CMD ["npm", "start"]
