FROM node:24-alpine
WORKDIR /app
COPY . .
ENV PORT=3000
EXPOSE 3000
# No npm install: zero dependencies by design.
CMD ["node", "server.js"]
