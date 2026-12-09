(async () => {
  'use strict';
  const root = document.getElementById('alex-taiwan-coral-map');
  const el = name => document.getElementById(`coral-map-${name}`);
  const scene = el('scene');
  const isolated = el('isolated');
  const selector = el('select');
  const slider = el('transect');
  const colorCorrection = el('color-correction');
  const pointMode = el('point-mode');
  const alternateViews = {
    splats: {button: el('splat-mode'), create: window.createCoralSplats, loading: 'Loading Gaussian splats…',
      openError: 'Gaussian splats could not be opened.'},
    mesh: {button: el('mesh-mode'), create: window.createCoralMesh, loading: 'Loading reef mesh…',
      openError: 'The reef mesh could not be opened.'},
  };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

  try {
    const data = window.coralMapData;
    root.dataset.highResolution = String(Boolean(data.highResolution));
    const binary = atob(data.binary);
    const compressed = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) compressed[i] = binary.charCodeAt(i);
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
    const bytes = await new Response(stream).arrayBuffer();
    if (bytes.byteLength !== data.count * 10) throw new Error('Point data is incomplete');
    const packedPositions = new DataView(bytes, 0, data.count * 6);
    const positions = new Float32Array(data.count * 3);
    for (let i = 0; i < positions.length; i++) {
      const axis = i % 3;
      positions[i] = data.low[axis] + data.step[axis] * packedPositions.getUint16(i * 2, true);
    }
    const colors = new Uint8Array(bytes, data.count * 6, data.count * 3);
    const ids = new Uint8Array(bytes, data.count * 9, data.count);
    const tonal = Uint8Array.from({length: 256}, (_, v) => 255 * (v / 255) ** 0.83);
    const span = data.high.map((v, i) => v - data.low[i]);
    const center = data.high.map((v, i) => (v + data.low[i]) / 2);
    const upright = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const startAtTransect = Boolean(data.startAtTransect && data.transect?.length);
    const mainView = {center, basis: data.openingBasis || upright, fit: span, yaw: startAtTransect ? 0 : -0.31,
      pitch: startAtTransect ? 0 : 0.27, zoom: startAtTransect ? 8 : 1, x: 0, y: 0};
    let cutoutView;
    let selected = data.initial;
    let station = null;
    let drawRequest = 0;
    let mapDirty = true;
    let cutoutDirty = true;
    let markerHits = [];
    let hitAt = () => 0;
    let corrected;
    let correctionActive = false;
    let pointCorrection = false;
    let inspectorLoad;
    let colorError = '';
    let viewMode = 'points';
    let viewError = '';

    const scratch = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
    const colorProbe = document.createElement('span');
    colorProbe.hidden = true;
    root.append(colorProbe);
    function themeColor(value) {
      colorProbe.style.color = value;
      return getComputedStyle(colorProbe).color;
    }

    function theme() {
      const accent = themeColor('var(--viz-series-2, var(--orange))');
      scratch.clearRect(0, 0, 1, 1);
      scratch.fillStyle = accent;
      scratch.fillRect(0, 0, 1, 1);
      return {rgb: scratch.getImageData(0, 0, 1, 1).data};
    }

    function updatePhoto() {
      const thumbnail = correctionActive ? corrected.thumbnails[selected] : data.instances[selected].thumb;
      el('photo').src = `data:image/jpeg;base64,${thumbnail}`;
    }

    function updateCorrection(active) {
      if (correctionActive === active) return;
      correctionActive = active;
      updatePhoto();
      cutoutDirty = true;
    }

    function stopCorrection() {
      pointCorrection = false;
      colorCorrection.checked = viewMode !== 'points';
      colorError = 'SLURPP colors could not be opened';
    }

    function updateDensity(status, modelFrame) {
      const message = modelFrame ? status
        : alternateViews[viewMode]?.loading || viewError || colorError ||
          (pointCorrection && !correctionActive ? 'Applying SLURPP colors…' : status);
      if (el('density').textContent !== message) el('density').textContent = message;
    }

    function loadInspector() {
      if (corrected) return Promise.resolve();
      inspectorLoad ??= window.loadCorrectedColors('inspector', data.count).then(result => {
        if (result.thumbnails?.length !== data.instances.length) throw new Error('Incomplete SLURPP source crops');
        corrected = result;
      }).finally(() => { inspectorLoad = null; });
      return inspectorLoad;
    }

    function chooseView(mode, message = '') {
      viewMode = mode;
      viewError = message;
      const usePoints = mode === 'points';
      pointMode.setAttribute('aria-pressed', String(usePoints));
      for (const [key, model] of Object.entries(alternateViews)) {
        model.button.setAttribute('aria-pressed', String(key === mode));
      }
      colorCorrection.disabled = !usePoints;
      colorCorrection.checked = !usePoints || pointCorrection;
      redraw('map');
    }

    function cameraAxes(view) {
      const [a, b, c] = view.basis;
      const yaw = Math.cos(view.yaw);
      const turn = Math.sin(view.yaw);
      const right = a.map((v, i) => v * yaw + b[i] * turn);
      const level = b.map((v, i) => v * yaw - a[i] * turn);
      const tilt = Math.sin(view.pitch);
      const rise = Math.cos(view.pitch);
      return [right, level.map((v, i) => v * rise + c[i] * tilt),
        c.map((v, i) => v * rise - level[i] * tilt)];
    }

    function glPoints() {
      const surface = document.createElement('canvas');
      const gl = surface.getContext('webgl', {antialias: false, preserveDrawingBuffer: true});
      if (!gl) return null;
      const program = gl.createProgram();
      const vertex = `
        attribute vec3 position, color;
        attribute float instance;
        uniform vec3 center, right, up, front, accent, pointOffset, pointStep;
        uniform vec4 screen;
        uniform float depthScale, diameter, highlighted;
        varying vec3 ink;
        varying float label;
        void main() {
          vec3 q = position * pointStep + pointOffset - center;
          float chosen = float(instance == highlighted);
          gl_Position = vec4(dot(q, right) * screen.x + screen.z,
            dot(q, up) * screen.y + screen.w, -dot(q, front) * depthScale - chosen * 0.00016, 1.0);
          gl_PointSize = diameter + chosen * 1.4;
          ink = mix(pow(color, vec3(0.83)), accent, chosen * 0.73);
          label = instance / 255.0;
        }`;
      const fragment = `
        precision mediump float;
        varying vec3 ink;
        varying float label;
        uniform bool picking;
        void main() {
          vec2 p = gl_PointCoord - vec2(0.5);
          if (dot(p,p) > 0.25) discard;
          gl_FragColor = picking ? vec4(label, 0.0, 0.0, 1.0) : vec4(ink, 1.0);
        }`;
      for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          console.warn(gl.getShaderInfoLog(shader));
          return null;
        }
        gl.attachShader(program, shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
      gl.useProgram(program);
      const attr = Object.fromEntries(['position', 'color', 'instance'].map(name => [name, gl.getAttribLocation(program, name)]));
      const uniform = Object.fromEntries(['center', 'right', 'up', 'front', 'accent', 'screen',
        'depthScale', 'diameter', 'highlighted', 'picking', 'pointOffset', 'pointStep'].map(name => [name, gl.getUniformLocation(program, name)]));
      gl.enable(gl.DEPTH_TEST);
      gl.disable(gl.DITHER);
      gl.uniform1f(uniform.depthScale, 1 / Math.max(Math.hypot(...span) * 1.1, 0.01));

      function upload(values) {
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, values, gl.STATIC_DRAW);
        return buffer;
      }

      function createCloud(xyz, rgb, labels, offset = [0, 0, 0], step = [1, 1, 1]) {
        return {xyz: upload(xyz), rgb: upload(rgb), labels: labels ? upload(labels) : null,
          count: xyz.length / 3, type: xyz instanceof Uint16Array ? gl.UNSIGNED_SHORT : gl.FLOAT, offset, step};
      }

      function disposeCloud(cloud) {
        gl.deleteBuffer(cloud.xyz);
        gl.deleteBuffer(cloud.rgb);
        if (cloud.correctedRgb) gl.deleteBuffer(cloud.correctedRgb);
        if (cloud.labels) gl.deleteBuffer(cloud.labels);
      }

      function setCorrectedColors(cloud, rgb) {
        cloud.correctedRgb = upload(rgb);
      }

      function drawCloud(cloud, start, count, useCorrected = false, offset = cloud.offset) {
        gl.uniform3fv(uniform.pointOffset, offset);
        gl.uniform3fv(uniform.pointStep, cloud.step);
        const rgb = useCorrected ? cloud.correctedRgb : cloud.rgb;
        for (const [where, buffer, size, type, normalized] of [
          [attr.position, cloud.xyz, 3, cloud.type, false], [attr.color, rgb, 3, gl.UNSIGNED_BYTE, true],
          [attr.instance, cloud.labels, 1, gl.UNSIGNED_BYTE, false],
        ]) {
          if (buffer) {
            gl.enableVertexAttribArray(where);
            gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
            gl.vertexAttribPointer(where, size, type, normalized, 0, 0);
          } else {
            gl.disableVertexAttribArray(where);
            gl.vertexAttrib1f(where, 0);
          }
        }
        gl.drawArrays(gl.POINTS, start, count);
      }

      const base = createCloud(positions, colors, ids);
      const tiles = data.tiles ? window.createCoralTiles(data, createCloud, setCorrectedColors, disposeCloud, redraw) : null;
      return (width, height, ratio, view, axes, scale, cx, cy, palette, modelFrame = null) => {
        if (gl.isContextLost()) return null;
        if (surface.width !== width || surface.height !== height) {
          surface.width = width;
          surface.height = height;
        }
        gl.viewport(0, 0, width, height);
        gl.uniform3fv(uniform.center, view.center);
        gl.uniform3fv(uniform.right, axes[0]);
        gl.uniform3fv(uniform.up, axes[1]);
        gl.uniform3fv(uniform.front, axes[2]);
        gl.uniform3f(uniform.accent, palette.rgb[0] / 255, palette.rgb[1] / 255, palette.rgb[2] / 255);
        gl.uniform4f(uniform.screen, 2 * scale / width, 2 * scale / height, 2 * cx / width - 1, 1 - 2 * cy / height);
        const diameter = clamp(1.45 * ratio * Math.sqrt(view.zoom), 1, 6);
        gl.uniform1f(uniform.highlighted, selected + 1);

        function hit(u, v) {
          const pixel = new Uint8Array(4);
          gl.uniform1i(uniform.picking, 1);
          gl.uniform1f(uniform.diameter, diameter);
          gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
          if (modelFrame?.markerCenters?.length === data.instances.length) {
            data.instances.forEach((coral, index) => {
              const anchor = modelFrame.markerCenters[index];
              const offset = anchor.map((value, axis) => value - coral.center[axis]);
              drawCloud(base, coral.start, coral.count, false, offset);
            });
          } else {
            drawCloud(base, 0, base.count);
          }
          gl.readPixels(u, height - 1 - v, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          gl.uniform1i(uniform.picking, 0);
          return pixel[3] ? pixel[0] : 0;
        }

        if (modelFrame) return {hit};
        gl.uniform1f(uniform.diameter, diameter);
        gl.uniform1i(uniform.picking, 0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        const plan = tiles?.(view, axes, width, height, scale, cx, cy, pointCorrection, Boolean(corrected));
        if (plan?.correctionFailed) stopCorrection();
        const useCorrected = plan?.corrected ?? Boolean(pointCorrection && corrected);
        if (useCorrected && !base.correctedRgb) setCorrectedColors(base, corrected.colors);
        let status = '';
        if (plan) {
          if (plan.missingOverview) drawCloud(base, 0, base.count, useCorrected);
          const fineDiameter = clamp(1.35 * ratio * Math.sqrt(Math.max(1, view.zoom / 4)), 1, 6);
          for (const draw of plan.draws) {
            gl.uniform1f(uniform.diameter, draw.detail ? fineDiameter : diameter);
            drawCloud(draw.cloud, draw.start, draw.count, useCorrected);
          }
          const coral = data.instances[selected];
          gl.uniform1f(uniform.diameter, fineDiameter);
          drawCloud(base, coral.start, coral.count, useCorrected);
          status = plan.totalCount ? `${plan.status} · ${plan.totalCount.toLocaleString()} points` : plan.status;
        } else {
          drawCloud(base, 0, base.count, useCorrected);
        }
        return {surface, corrected: useCorrected, status, hit};
      };
    }

    function pointCanvas(canvas, gpu = null) {
      const ctx = canvas.getContext('2d');
      let image;
      let depth;
      let targets;
      return (view, start, count, palette, isMap) => {
        const bounds = canvas.getBoundingClientRect();
        const ratio = Math.min(window.devicePixelRatio || 1, data.highResolution ? 3 : 1.6);
        const width = Math.max(1, Math.round(bounds.width * ratio));
        const height = Math.max(1, Math.round(bounds.height * ratio));
        const axes = cameraAxes(view);
        const [right, up, front] = axes;
        const scale = Math.min(width / Math.max(view.fit[0], 0.01), height / Math.max(view.fit[1], 0.01)) * view.zoom / 1.13;
        const cx = width / 2 + view.x * ratio;
        const cy = height / 2 + view.y * ratio;
        const project = p => {
          const q = p.map((v, i) => v - view.center[i]);
          return [(cx + scale * dot(q, right)) / ratio, (cy - scale * dot(q, up)) / ratio];
        };
        const model = isMap ? alternateViews[viewMode] : null;
        let modelFrame;
        if (model?.renderer && corrected) {
          modelFrame = model.renderer(width, height, view.center, axes, scale, cx, cy);
          if (!modelFrame) {
            model.renderer = null;
            chooseView('points', `${model.button.textContent} could not be rendered. Try switching views again.`);
          }
        }
        const glFrame = modelFrame ? null : gpu?.(width, height, ratio, view, axes, scale, cx, cy, palette);
        const frame = modelFrame ?? glFrame;
        if (isMap) {
          updateCorrection(Boolean(modelFrame) || (glFrame?.corrected ?? Boolean(pointCorrection && corrected)));
          updateDensity(frame?.status ?? 'Overview · WebGL is required for tiled detail', modelFrame);
        }
        const hit = (x, y) => {
          const u = Math.round(x * ratio);
          const v = Math.round(y * ratio);
          if (u < 0 || u >= width || v < 0 || v >= height) return 0;
          if (modelFrame) return gpu?.(width, height, ratio, view, axes, scale, cx, cy, palette, modelFrame)?.hit(u, v) ?? 0;
          return glFrame ? glFrame.hit(u, v) : targets[v * width + u];
        };
        if (frame) {
          if (canvas.width !== width) canvas.width = width;
          if (canvas.height !== height) canvas.height = height;
          ctx.clearRect(0, 0, width, height);
          ctx.drawImage(frame.surface, 0, 0);
          return {ctx, ratio, project, hit, markerCenters: frame.markerCenters};
        }
        if (!image || image.width !== width || image.height !== height) {
          canvas.width = width;
          canvas.height = height;
          image = ctx.createImageData(width, height);
          depth = new Float32Array(width * height);
          targets = new Uint8Array(width * height);
        }
        image.data.fill(0);
        depth.fill(-Infinity);
        targets.fill(0);
        const [ox, oy, oz] = view.center;
        const cutoutRadius = data.highResolution ? clamp(1.2 * Math.sqrt(12_000 / count), 1.2, 2.2) : 2.15;
        const radius = clamp(Math.round(ratio * (isMap ? 0.94 : cutoutRadius) * Math.sqrt(view.zoom)), 1, 5);
        const step = isMap ? Math.max(1, Math.ceil(count / 350_000)) : 1;
        const pointColors = correctionActive ? corrected.colors : colors;
        for (let row = start; row < start + count; row += step) {
          const i = row * 3;
          const a = positions[i] - ox;
          const b = positions[i + 1] - oy;
          const c = positions[i + 2] - oz;
          const x = Math.round(cx + scale * (a * right[0] + b * right[1] + c * right[2]));
          const y = Math.round(cy - scale * (a * up[0] + b * up[1] + c * up[2]));
          if (x < -radius || x >= width + radius || y < -radius || y >= height + radius) continue;
          const z = a * front[0] + b * front[1] + c * front[2];
          const chosen = isMap && ids[row] === selected + 1;
          const size = chosen ? radius + 1 : radius;
          const overlap = chosen ? 0.73 : 0;
          const red = tonal[pointColors[i]] * (1 - overlap) + palette.rgb[0] * overlap;
          const green = tonal[pointColors[i + 1]] * (1 - overlap) + palette.rgb[1] * overlap;
          const blue = tonal[pointColors[i + 2]] * (1 - overlap) + palette.rgb[2] * overlap;
          for (let dy = -size; dy <= size; dy++) {
            if (y + dy < 0 || y + dy >= height) continue;
            const scan = (y + dy) * width + x;
            for (let dx = -size; dx <= size; dx++) {
              if (x + dx < 0 || x + dx >= width || dx * dx + dy * dy > size * size) continue;
              const px = scan + dx;
              if (z <= depth[px]) continue;
              depth[px] = z;
              const offset = px * 4;
              image.data[offset] = red;
              image.data[offset + 1] = green;
              image.data[offset + 2] = blue;
              image.data[offset + 3] = dx * dx + dy * dy < size * size - 0.8 ? 255 : 198;
              targets[px] = ids[row];
            }
          }
        }
        ctx.putImageData(image, 0, 0);
        return {ctx, ratio, project, hit};
      };
    }

    const gpuMap = data.highResolution ? glPoints() : null;
    const drawMap = pointCanvas(scene, gpuMap);
    const drawCutout = pointCanvas(isolated);
    const pins = [];
    const transectOrder = [...data.instances.keys()].sort((a, b) =>
      sourceFrame(data.instances[a]) - sourceFrame(data.instances[b]));
    for (const index of transectOrder) {
      const coral = data.instances[index];
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = `${coral.id} · ${coral.form}`;
      selector.append(option);

      const pin = document.createElement('button');
      pin.type = 'button';
      pin.className = 'coral-pin';
      pin.textContent = coral.id;
      pin.setAttribute('aria-label', `Inspect ${coral.id}, ${coral.form}`);
      pin.setAttribute('aria-pressed', 'false');
      pin.hidden = true;
      pin.addEventListener('click', () => select(index));
      el('markers').append(pin);
      pins[index] = pin;
    }

    function drawMarkers(map) {
      markerHits = [];
      const {ctx, ratio, project} = map;
      const width = scene.width / ratio;
      const height = scene.height / ratio;
      const pinStyle = getComputedStyle(pins[0]);
      const pinWidth = parseFloat(pinStyle.width);
      const pinHeight = parseFloat(pinStyle.height);
      const gapX = pinWidth / 2 + 14;
      const gapY = pinHeight / 2 + 14;
      const offsets = [[0, -gapY], [0, gapY], [gapX, 0], [-gapX, 0],
        [gapX, -gapY], [-gapX, -gapY], [gapX, gapY], [-gapX, gapY],
        [0, -2 * gapY], [0, 2 * gapY], [2 * gapX, 0], [-2 * gapX, 0]];
      const visible = new Set();
      ctx.save();
      ctx.scale(ratio, ratio);
      ctx.lineCap = 'round';
      const order = [selected, ...data.instances.keys()].filter((id, i) => i === 0 || id !== selected);
      for (const i of order) {
        const [px, py] = project(map.markerCenters?.[i] ?? data.instances[i].center);
        if (px < 5 || px > width - 5 || py < 5 || py > height - 5) continue;
        const spot = offsets.map(([dx, dy]) => [px + dx, py + dy]).find(([x, y]) =>
          x > pinWidth / 2 + 6 && x < width - pinWidth / 2 - 6 &&
          y > pinHeight / 2 + 6 && y < height - pinHeight / 2 - 6 &&
          markerHits.every(mark => Math.abs(x - mark.labelX) >= pinWidth + 8 ||
            Math.abs(y - mark.labelY) >= pinHeight + 8));
        if (!spot) continue;
        const [x, y] = spot;
        const active = i === selected;
        visible.add(i);
        markerHits.push({i, x: px, y: py, labelX: x, labelY: y});
        const pin = pins[i];
        pin.style.left = `${x}px`;
        pin.style.top = `${y}px`;
        pin.setAttribute('aria-pressed', String(active));

        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(x, y);
        ctx.strokeStyle = '#132532';
        ctx.lineWidth = 5;
        ctx.stroke();
        ctx.strokeStyle = active ? '#ffba69' : '#fff';
        ctx.lineWidth = 2.5;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(px, py, active ? 7 : 5, 0, 2 * Math.PI);
        ctx.fillStyle = ctx.strokeStyle;
        ctx.fill();
        ctx.strokeStyle = '#132532';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.restore();
      pins.forEach((pin, i) => { pin.hidden = !visible.has(i); });
    }

    function render() {
      const palette = theme();
      if (mapDirty) {
        const map = drawMap(mainView, 0, data.count, palette, true);
        hitAt = map.hit;
        drawMarkers(map);
        mapDirty = false;
      }
      if (cutoutDirty) {
        const coral = data.instances[selected];
        drawCutout(cutoutView, coral.start, coral.count, palette, false);
        cutoutDirty = false;
      }
    }

    function redraw(view = 'both') {
      mapDirty ||= view !== 'cutout';
      cutoutDirty ||= view !== 'map';
      if (!drawRequest) drawRequest = requestAnimationFrame(() => {
        drawRequest = 0;
        render();
      });
    }

    function saveSelection() {
      const coral = data.instances[selected];
      window.openai?.setWidgetState?.({
        modelContent: {id: coral.id, growthForm: coral.form, sourceFrame: coral.frame},
        privateContent: {selected, yaw: mainView.yaw, pitch: mainView.pitch,
          zoom: mainView.zoom, x: mainView.x, y: mainView.y, station},
      })?.catch(() => {});
    }

    function pathAt(value) {
      const path = data.transect;
      const index = value * (path.length - 1) / 1000;
      const start = path[Math.floor(index)];
      const end = path[Math.ceil(index)];
      const mix = index - Math.floor(index);
      return start.map((v, i) => v + (end[i] - v) * mix);
    }

    function locate(value, moveCamera) {
      if (!data.transect?.length) return;
      const position = clamp(value, 0, 1000);
      slider.value = String(Math.round(position));
      const frame = `Frame ${Math.round(pathAt(position)[3]).toLocaleString()}`;
      el('position').value = frame;
      slider.setAttribute('aria-valuetext', frame);
      if (moveCamera) {
        station = position;
        // Frame the first and last sections with the reef inside the viewport.
        const margin = startAtTransect ? Math.min(460, 500 / mainView.zoom) : 0;
        const framed = margin + position * (1 - 2 * margin / 1000);
        mainView.center = pathAt(framed).slice(0, 3);
      }
    }

    function sourceFrame(coral) {
      return Number(coral.frame.match(/\d+/)?.[0] || 0);
    }

    function select(index, persist = true) {
      if (!data.instances[index]) return;
      selected = index;
      selector.value = String(index);
      const coral = data.instances[index];
      el('form').textContent = coral.form;
      el('views').textContent = `${coral.observations} matching keyframes`;
      el('frame').textContent = `Frame ${sourceFrame(coral)}`;
      el('photo').alt = `Source image crop for ${coral.id}, ${coral.form.toLowerCase()}`;
      updatePhoto();
      let radius = 0;
      for (let row = coral.start; row < coral.start + coral.count; row++) {
        const at = row * 3;
        radius = Math.max(radius, Math.hypot(positions[at] - coral.center[0],
          positions[at + 1] - coral.center[1], positions[at + 2] - coral.center[2]));
      }
      cutoutView = {center: coral.center, basis: coral.view, fit: [2 * radius, 2 * radius],
        yaw: 0, pitch: 0.06, zoom: 1, x: 0, y: 0};
      if (persist) saveSelection();
      redraw();
    }

    function restore(snapshot) {
      const state = snapshot?.privateContent;
      if (!state || !Number.isInteger(state.selected) || !data.instances[state.selected]) return false;
      for (const key of ['yaw', 'pitch', 'zoom', 'x', 'y']) {
        if (Number.isFinite(state[key])) mainView[key] = state[key];
      }
      mainView.zoom = clamp(mainView.zoom, 0.55, 18);
      if (Number.isFinite(state.station)) locate(state.station, true);
      select(state.selected, false);
      return true;
    }

    function pick(x, y) {
      const nearest = markerHits.reduce((best, mark) => {
        const distance = Math.hypot(x - mark.x, y - mark.y);
        return distance < best.distance ? {i: mark.i, distance} : best;
      }, {i: -1, distance: 12});
      if (nearest.i >= 0) select(nearest.i);
      else {
        const label = hitAt(x, y);
        if (label) select(label - 1);
      }
    }

    function orbit(canvas, getView, onPick, onMove = () => {}) {
      const pointers = new Map();
      const viewName = canvas === scene ? 'map' : 'cutout';
      const traverse = startAtTransect && canvas === scene;
      let moved;
      let wheelTimer;
      function zoomAt(view, change, from, to = from) {
        const bounds = canvas.getBoundingClientRect();
        const cx = bounds.left + bounds.width / 2;
        const cy = bounds.top + bounds.height / 2;
        const next = clamp(view.zoom * change, 0.55, 18);
        const scale = next / view.zoom;
        view.x = to[0] - cx - (from[0] - cx - view.x) * scale;
        view.y = to[1] - cy - (from[1] - cy - view.y) * scale;
        view.zoom = next;
      }
      canvas.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        moved = pointers.size > 0;
        pointers.set(e.pointerId, [e.clientX, e.clientY]);
        canvas.setPointerCapture(e.pointerId);
      });
      canvas.addEventListener('pointermove', e => {
        const prior = pointers.get(e.pointerId);
        if (!prior) return;
        const dx = e.clientX - prior[0];
        const dy = e.clientY - prior[1];
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = true;
        pointers.set(e.pointerId, [e.clientX, e.clientY]);
        const view = getView();
        if (pointers.size > 1) {
          const other = [...pointers].find(([id]) => id !== e.pointerId)[1];
          const change = Math.hypot(e.clientX - other[0], e.clientY - other[1]) /
            Math.max(1, Math.hypot(prior[0] - other[0], prior[1] - other[1]));
          const midpoint = p => [(p[0] + other[0]) / 2, (p[1] + other[1]) / 2];
          zoomAt(view, change, midpoint(prior), midpoint([e.clientX, e.clientY]));
        } else if (traverse && !e.shiftKey) {
          const direction = Math.cos(view.yaw) >= 0 ? 1 : -1;
          if (dx) locate(station - direction * dx * 1130 / (canvas.clientWidth * view.zoom), true);
          view.y += dy;
        } else if (!traverse && e.shiftKey) {
          view.x += dx;
          view.y += dy;
        } else {
          view.yaw -= dx * 0.007;
          view.pitch += dy * 0.007;
        }
        redraw(viewName);
      });
      canvas.addEventListener('pointerup', e => {
        if (!pointers.delete(e.pointerId)) return;
        if (!moved && onPick) {
          const rect = canvas.getBoundingClientRect();
          onPick(e.clientX - rect.left, e.clientY - rect.top);
        } else if (!pointers.size) onMove();
      });
      canvas.addEventListener('pointercancel', e => {pointers.delete(e.pointerId);});
      const wheelTarget = canvas === scene ? scene.parentElement : canvas;
      wheelTarget.addEventListener('wheel', e => {
        e.preventDefault();
        zoomAt(getView(), Math.exp(-e.deltaY * 0.0015), [e.clientX, e.clientY]);
        clearTimeout(wheelTimer);
        wheelTimer = setTimeout(onMove, 180);
        redraw(viewName);
      }, {passive: false});
    }

    el('details').hidden = false;
    el('status').hidden = true;
    const pointCount = (data.totalPoints || data.count).toLocaleString();
    el('model').textContent = `${data.model} · ${pointCount} points · ${pins.length} coral instances`;
    el('density').hidden = !data.tiles;
    colorCorrection.checked = false;
    colorCorrection.disabled = false;
    colorCorrection.addEventListener('change', async () => {
      pointCorrection = colorCorrection.checked;
      colorError = '';
      viewError = '';
      redraw('map');
      if (!pointCorrection || corrected) return;
      try {
        await loadInspector();
      } catch (error) {
        if (pointCorrection) stopCorrection();
        console.warn(error.message);
      } finally {
        redraw('map');
      }
    });
    pointMode.disabled = false;
    pointMode.addEventListener('click', () => chooseView('points'));
    for (const [mode, model] of Object.entries(alternateViews)) {
      model.button.disabled = false;
      model.button.addEventListener('click', async () => {
        if (viewMode === mode) return;
        chooseView(mode);
        try {
          if (!model.renderer && !model.pending) {
            model.pending = model.create(() => redraw('map')).then(renderer => { model.renderer = renderer; })
              .finally(() => { model.pending = null; });
          }
          await Promise.all([model.pending, loadInspector()]);
        } catch (error) {
          const message = error.message.endsWith('WebGL 2') ? error.message : model.openError;
          if (viewMode === mode) chooseView('points', message);
          console.warn(error.message);
        } finally {
          redraw('map');
        }
      });
    }
    selector.disabled = false;
    if (data.transect?.length) {
      el('navigation').hidden = false;
      locate(0, startAtTransect);
      slider.addEventListener('input', () => {
        if (station === null) mainView.zoom = Math.max(data.tiles ? 8 : 4, mainView.zoom);
        locate(Number(slider.value), true);
        mainView.x = 0;
        mainView.y = 0;
        redraw('map');
      });
      slider.addEventListener('change', saveSelection);
    }
    if (startAtTransect) el('help').textContent = 'Select a coral pin · Drag to move along the transect · Shift-drag to orbit · Scroll or pinch to zoom';
    if (!restore(window.openai?.widgetState)) select(data.initial, false);
    selector.addEventListener('change', () => {
      const index = Number(selector.value);
      if (startAtTransect) {
        const frame = sourceFrame(data.instances[index]);
        const next = data.transect.findIndex(point => point[3] >= frame);
        if (next >= 0) locate(1000 * next / (data.transect.length - 1), true);
        mainView.x = 0;
        mainView.y = 0;
      }
      select(index);
    });
    orbit(scene, () => mainView, pick, saveSelection);
    orbit(isolated, () => cutoutView);
    window.addEventListener('openai:set_globals', event => {
      restore(event.detail?.globals?.widgetState);
      redraw();
    });
    new ResizeObserver(() => redraw()).observe(root);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => redraw());
    render();
  } catch (error) {
    el('status').hidden = true;
    el('error').hidden = false;
    el('error').textContent = 'The 3D reconstruction could not be loaded.';
    console.error(error);
  }
})();
