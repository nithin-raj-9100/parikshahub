FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/platform/package.json packages/platform/
COPY services/identity/package.json services/identity/
COPY services/application/package.json services/application/
COPY services/payment/package.json services/payment/
COPY services/allocation/package.json services/allocation/
COPY services/admitcard/package.json services/admitcard/
COPY services/scanning/package.json services/scanning/
COPY services/scoring/package.json services/scoring/
COPY services/notification/package.json services/notification/
COPY services/readmodel/package.json services/readmodel/
COPY services/gateway/package.json services/gateway/
COPY simulators/payment-gateway/package.json simulators/payment-gateway/
COPY simulators/sms-vendor/package.json simulators/sms-vendor/
COPY simulators/whatsapp-vendor/package.json simulators/whatsapp-vendor/
COPY simulators/scanning-hub/package.json simulators/scanning-hub/
COPY simulators/department-endpoint/package.json simulators/department-endpoint/
COPY apps/web/package.json apps/web/
COPY tools/migrate/package.json tools/migrate/
COPY tools/seed/package.json tools/seed/
COPY tools/supervisor/package.json tools/supervisor/
COPY tools/dev/package.json tools/dev/
COPY tools/scenario-runner/package.json tools/scenario-runner/
COPY tools/load-test/package.json tools/load-test/

RUN npm ci --include=dev --no-audit --no-fund

COPY . .
RUN npm run build

ENV NODE_ENV=production
EXPOSE 3000
CMD ["sh", "-c", "node tools/migrate/dist/index.js && node tools/seed/dist/index.js && exec node tools/supervisor/dist/index.js"]
