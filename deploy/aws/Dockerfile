# The storage server for container services, where uploads can be larger than Lambda allows.
# Build after `npm run bundle -w deploy/aws`, with this directory as the context.
FROM node:22-slim
WORKDIR /app
COPY bundle/storage.mjs ./
USER node
EXPOSE 8080
CMD ["node", "storage.mjs"]
