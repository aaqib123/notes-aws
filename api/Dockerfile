# Stage 1: build the application and provide a build-time image.
# All dependencies and source files are needed here so NestJS can compile TypeScript
# into JavaScript in /app/dist. The migrate service can target this stage and run
# Drizzle migrations without also building or starting the production runtime.
FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

# Stage 2: create the lean production runtime.
# Only production dependencies and compiled output are copied here. Development
# dependencies and source files are left behind, keeping the final image smaller
# and reducing the runtime attack surface. The node user provides better isolation.
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]