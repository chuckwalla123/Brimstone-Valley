FROM node:20-slim

WORKDIR /app

COPY server/package*.json ./server/
RUN npm --prefix server install --omit=dev

COPY server/server.js server/bettingMode.js server/bettingRoundWorker.js server/standardMatchResume.js ./server/
COPY shared/gameLogic.js shared/battleWire.js ./shared/
COPY src/battleEngine.js src/targeting.js src/spell.js src/spells.js src/effects.js src/heroes.js ./src/
COPY src/tower/augments.js ./src/tower/
COPY src/ai/ ./src/ai/

EXPOSE 3002

CMD ["node", "server/server.js"]