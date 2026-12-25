FROM eclipse-temurin:21-jre@sha256:a80c51f2d09a3e7e00d521f1c817bbceb6b3be94109b4a784d46078099882dda AS camera-java
FROM oven/bun:1.4.0@sha256:5ff609364c049b54eb0ff560ec96319729a972078ef2c755d758f0c6ef89c2d6
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git ffmpeg python3 xvfb \
    pulseaudio pulseaudio-utils \
    libgl1-mesa-dri libglx-mesa0 libgl1 libegl1 libxrandr2 libxcursor1 libxi6 libxxf86vm1 fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
COPY --from=camera-java /opt/java/openjdk /opt/native-camera/java
COPY deploy/native-camera-assets.py /opt/native-camera/native-camera-assets.py
RUN python3 /opt/native-camera/native-camera-assets.py /opt/native-camera/client
COPY deploy/native-camera.py /opt/native-camera/native-camera.py
RUN python3 /opt/native-camera/native-camera.py --smoke-test
WORKDIR /opt/mine-ai
COPY deploy/mine-ai-source/package.json deploy/mine-ai-source/bun.lock /opt/mine-ai/
RUN bun install --frozen-lockfile --production
COPY deploy/viewer-package*.json /opt/viewer/
RUN cd /opt/viewer && cp viewer-package.json package.json && cp viewer-package-lock.json package-lock.json && bun install --frozen-lockfile --production && sed -i "s/require('canvas')/require('@napi-rs\/canvas')/g" node_modules/prismarine-viewer/viewer/lib/entities.js \
    && sed -i '/chunkColumnLoad: function (pos)/i\      chunkColumnUnload: function (pos) { worldView.unloadChunk(pos) },' node_modules/prismarine-viewer/viewer/lib/worldView.js
COPY deploy/mine-ai-source/ /opt/mine-ai/
COPY deploy/viewer.mjs /opt/viewer/viewer.mjs
COPY deploy/recording.mjs /opt/viewer/recording.mjs
COPY deploy/native-camera.mjs /opt/viewer/native-camera.mjs
COPY deploy/inside.mjs /opt/mine-ai/inside.mjs
COPY deploy/viewer.patch /tmp/viewer.patch
RUN cd /opt/mine-ai && git apply /tmp/viewer.patch
ARG ACACIA_SOURCE_COMMIT=
ARG ACACIA_SOURCE_WORKING_TREE=
ARG ACACIA_SOURCE_DIGEST=
LABEL org.opencontainers.image.acacia-revision="${ACACIA_SOURCE_COMMIT}" \
      org.opencontainers.image.acacia-working-tree="${ACACIA_SOURCE_WORKING_TREE}" \
      org.opencontainers.image.acacia-source-digest="${ACACIA_SOURCE_DIGEST}"
ENTRYPOINT ["bun", "/opt/mine-ai/inside.mjs"]
