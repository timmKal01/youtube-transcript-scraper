FROM apify/actor-node:20

COPY package*.json ./
RUN npm install --omit=dev --omit=optional \
    && echo "Installed NPM packages:" \
    && (npm list --omit=dev --all || true) \
    && echo "Node.js version:" \
    && node --version \
    && echo "NPM version:" \
    && npm --version

COPY . ./

# Node runs directly, not through npm: npm stays in memory next to it and a small run needs that room.
# The heap is capped (old space 5/8 of the run's memory, small young space). Node can't see how small the container is, so without the cap it
# keeps garbage until Apify kills the run.
CMD ["sh", "-c", "exec node --max-old-space-size=$(( ${ACTOR_MEMORY_MBYTES:-256} * 5 / 8 )) --max-semi-space-size=4 src/main.js"]
