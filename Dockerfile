FROM mcr.microsoft.com/playwright:v1.48.0-jammy
WORKDIR /srv
COPY package.json package-lock.json* ./
RUN npm ci || npm i
COPY . .
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
CMD ["node","server.js"]
