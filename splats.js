/* Orthographic Gaussian rendering in the coral point map's coordinates. */
(() => {
  'use strict';
  const recordSize = 20;
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

  const vertex = `#version 300 es
    in vec3 packedPosition, packedScale;
    in vec4 rotation, color;
    in vec2 corner;
    uniform vec3 positionLow, positionStep, logScaleLow, logScaleStep;
    uniform vec3 center, right, up;
    uniform vec2 size, principal;
    uniform float pixelsPerUnit;
    out vec2 gaussian;
    out vec4 ink;

    vec3 rotate(vec4 quaternion, vec3 vector) {
      vec3 side = 2.0 * cross(quaternion.yzw, vector);
      return vector + quaternion.x * side + cross(quaternion.yzw, side);
    }

    void main() {
      vec3 point = positionLow + packedPosition * positionStep - center;
      vec3 sigma = exp(logScaleLow + packedScale * logScaleStep);
      vec4 inverseRotation = normalize(rotation) * vec4(1.0, -1.0, -1.0, -1.0);
      vec3 x = sigma * rotate(inverseRotation, right) * pixelsPerUnit;
      vec3 y = sigma * rotate(inverseRotation, up) * pixelsPerUnit;
      // Cholesky factor of the covariance projected onto the image plane.
      float scaleX = sqrt(dot(x, x) + 0.3);
      float shear = dot(x, y) / scaleX;
      float scaleY = sqrt(max(dot(y, y) + 0.3 - shear * shear, 0.05));
      gaussian = corner * 3.33;
      vec2 delta = vec2(scaleX * gaussian.x, shear * gaussian.x + scaleY * gaussian.y);
      vec2 pixel = principal + pixelsPerUnit * vec2(dot(point, right), dot(point, up)) + delta;
      gl_Position = vec4(2.0 * pixel / size - 1.0, 0.0, 1.0);
      ink = color;
    }`;

  const fragment = `#version 300 es
    precision highp float;
    in vec2 gaussian;
    in vec4 ink;
    out vec4 pixel;
    void main() {
      float alpha = min(0.999, ink.a * exp(-0.5 * dot(gaussian, gaussian)));
      if (alpha < 1.0 / 255.0) discard;
      pixel = vec4(ink.rgb * alpha, alpha);
    }`;

  function link(gl) {
    const program = gl.createProgram();
    for (const [kind, text] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(kind);
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    return program;
  }

  function sortBackToFront(positions, count) {
    const depths = new Float32Array(count);
    const buckets = new Uint16Array(count);
    const offsets = new Uint32Array(16_384);
    const ordered = new Uint32Array(count);
    let previous;
    return front => {
      if (previous && front.every((v, i) => v === previous[i])) return ordered;
      previous = front;
      const [fx, fy, fz] = front;
      let low = Infinity;
      let high = -Infinity;
      for (let i = 0, j = 0; i < count; i++, j += 3) {
        const depth = positions[j] * fx + positions[j + 1] * fy + positions[j + 2] * fz;
        depths[i] = depth;
        low = Math.min(low, depth);
        high = Math.max(high, depth);
      }
      const scale = (offsets.length - 1) / Math.max(high - low, 1e-6);
      offsets.fill(0);
      for (let i = 0; i < count; i++) {
        const bucket = Math.min(offsets.length - 1, Math.max(0, Math.floor((depths[i] - low) * scale)));
        buckets[i] = bucket;
        offsets[bucket]++;
      }
      for (let bucket = 0, cursor = 0; bucket < offsets.length; bucket++) {
        const length = offsets[bucket];
        offsets[bucket] = cursor;
        cursor += length;
      }
      // The map's front axis points toward the viewer.
      for (let i = 0; i < count; i++) ordered[offsets[buckets[i]]++] = i;
      return ordered;
    };
  }

  function chunkData(bytes, start, count, low, step) {
    const integerPositions = new Uint16Array(bytes, start * recordSize, count * 10);
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      for (let axis = 0; axis < 3; axis++) {
        positions[3 * i + axis] = low[axis] + integerPositions[10 * i + axis] * step[axis];
      }
    }
    return {records: new Uint32Array(bytes, start * recordSize, count * 5), positions, count};
  }

  function streamDetail(bytes, metadata, redraw) {
    const {positionLow, positionStep, radius} = metadata;
    const mobile = matchMedia('(pointer: coarse)').matches;
    const detailLimit = mobile ? 580_000 : 870_000;
    const cacheLimit = mobile ? 980_000 : 1_600_000;
    const cache = new Map();
    const pending = new Set();
    const failed = new Set();
    let active = [];
    let batch;
    const sections = metadata.sections.map(section => {
      const {low, high, overviewStart, overviewCount} = section;
      if (!Number.isInteger(overviewStart) || !Number.isInteger(overviewCount) || overviewCount < 1 ||
          overviewStart < 0 || overviewStart + overviewCount > metadata.count) {
        throw new Error('Invalid Gaussian section index');
      }
      return {
        ...section,
        midpoint: low.map((x, i) => (x + high[i]) / 2),
        half: low.map((x, i) => (high[i] - x) / 2),
        overview: chunkData(bytes, overviewStart, overviewCount, positionLow, positionStep),
      };
    });

    function load(section) {
      const key = section.key;
      pending.add(key);
      window.loadCoralSplatData(key).then(({bytes, metadata}) => {
        if (metadata?.count !== section.count || bytes.byteLength !== section.count * recordSize) {
          throw new Error(`Incomplete Gaussian section ${key}`);
        }
        cache.set(key, chunkData(bytes, 0, section.count, positionLow, positionStep));
      }).catch(error => {
        failed.add(key);
        console.warn(error.message);
      }).finally(() => {
        pending.delete(key);
        redraw();
      });
    }

    function assemble(sources) {
      if (batch && sources.length === active.length && sources.every((source, index) => source === active[index])) {
        return batch;
      }
      const count = sources.reduce((total, source) => total + source.count, 0);
      const records = new Uint32Array(count * 5);
      const positions = new Float32Array(count * 3);
      let start = 0;
      for (const source of sources) {
        records.set(source.records, start * 5);
        positions.set(source.positions, start * 3);
        start += source.count;
      }
      active = sources;
      batch = {count, records, positions, byDepth: sortBackToFront(positions, count)};
      return batch;
    }

    return (right, up, minX, maxX, minY, maxY) => {
      const absRight = right.map(Math.abs);
      const absUp = up.map(Math.abs);
      const centerX = (minX + maxX) / 2;
      const centerY = (minY + maxY) / 2;
      const visible = [];
      for (const section of sections) {
        const x = dot(section.midpoint, right);
        const y = dot(section.midpoint, up);
        const rx = dot(section.half, absRight);
        const ry = dot(section.half, absUp);
        if (x + rx < minX || x - rx > maxX || y + ry < minY || y - ry > maxY) continue;
        visible.push({section, distance: Math.hypot(x - centerX, y - centerY)});
      }
      const wanted = new Set();
      if (maxX - minX < 11 + 2 * radius) {
        let total = 0;
        for (const {section} of [...visible].sort((a, b) => a.distance - b.distance)) {
          if (total + section.count > detailLimit && total > 0) continue;
          total += section.count;
          wanted.add(section.key);
          if (cache.has(section.key)) {
            const current = cache.get(section.key);
            cache.delete(section.key);
            cache.set(section.key, current);
          } else if (pending.size < 2 && !pending.has(section.key) && !failed.has(section.key)) {
            load(section);
          }
        }
      }
      for (const key of failed) {
        if (!wanted.has(key)) failed.delete(key);
      }
      let cached = [...cache.values()].reduce((total, entry) => total + entry.count, 0);
      for (const [key, entry] of cache) {
        if (cached <= cacheLimit) break;
        if (wanted.has(key)) continue;
        cache.delete(key);
        cached -= entry.count;
      }
      const sources = visible.map(({section}) =>
        (wanted.has(section.key) ? cache.get(section.key) : null) ?? section.overview);
      const missing = [...wanted].filter(key => !cache.has(key));
      const status = missing.some(key => !failed.has(key)) ? 'Loading splat detail…'
        : missing.length ? 'Some splat detail could not be loaded'
        : wanted.size ? 'Splat detail' : 'Splat overview';
      return {batch: assemble(sources), status};
    };
  }

  window.createCoralSplats = async redraw => {
    const surface = document.createElement('canvas');
    const gl = surface.getContext('webgl2', {antialias: false, preserveDrawingBuffer: true});
    if (!gl) throw new Error('Splats require WebGL 2');
    const program = link(gl);
    const {bytes, metadata} = await window.loadCoralSplatData();
    const {count, positionLow, positionStep, logScaleLow, logScaleStep, radius} = metadata;
    if (!Number.isInteger(count) || count <= 0 || bytes.byteLength !== count * recordSize ||
        !metadata.sections?.length) {
      throw new Error('Incomplete Gaussian splat data');
    }
    gl.useProgram(program);
    const uniforms = Object.fromEntries(['positionLow', 'positionStep', 'logScaleLow', 'logScaleStep',
      'center', 'right', 'up', 'size', 'principal', 'pixelsPerUnit'].map(name => [name, gl.getUniformLocation(program, name)]));
    gl.uniform3fv(uniforms.positionLow, positionLow);
    gl.uniform3fv(uniforms.positionStep, positionStep);
    gl.uniform3fv(uniforms.logScaleLow, logScaleLow);
    gl.uniform3fv(uniforms.logScaleStep, logScaleStep);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(program, 'corner');
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    for (const [name, size, type, normalized, offset] of [
      ['packedPosition', 3, gl.UNSIGNED_SHORT, false, 0],
      ['packedScale', 3, gl.UNSIGNED_SHORT, false, 6],
      ['rotation', 4, gl.BYTE, true, 12],
      ['color', 4, gl.UNSIGNED_BYTE, true, 16],
    ]) {
      const attribute = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(attribute);
      gl.vertexAttribPointer(attribute, size, type, normalized, recordSize, offset);
      gl.vertexAttribDivisor(attribute, 1);
    }

    const tiling = streamDetail(bytes, metadata, redraw);
    let visible = new Uint32Array(0);

    return (width, height, center, axes, scale, cx, cy) => {
      if (gl.isContextLost()) return null;
      if (surface.width !== width || surface.height !== height) {
        surface.width = width;
        surface.height = height;
      }
      const [right, up, front] = axes;
      const margin = radius + 2 / scale;
      const minX = dot(center, right) - cx / scale - margin;
      const maxX = minX + width / scale + 2 * margin;
      const minY = dot(center, up) - (height - cy) / scale - margin;
      const maxY = minY + height / scale + 2 * margin;
      const {batch, status} = tiling(right, up, minX, maxX, minY, maxY);
      const {count, records, positions, byDepth} = batch;
      if (visible.length < records.length) visible = new Uint32Array(records.length);
      const [rx, ry, rz] = right;
      const [ux, uy, uz] = up;
      const sorted = byDepth(front);
      let cursor = 0;
      for (let n = 0; n < count; n++) {
        const i = sorted[n];
        const x = positions[3 * i], y = positions[3 * i + 1], z = positions[3 * i + 2];
        const horizontal = x * rx + y * ry + z * rz;
        if (horizontal < minX || horizontal > maxX) continue;
        const vertical = x * ux + y * uy + z * uz;
        if (vertical < minY || vertical > maxY) continue;
        const first = 5 * i;
        for (let k = 0; k < 5; k++) visible[cursor++] = records[first + k];
      }
      gl.bufferData(gl.ARRAY_BUFFER, visible.subarray(0, cursor), gl.DYNAMIC_DRAW);
      gl.viewport(0, 0, width, height);
      gl.uniform3fv(uniforms.center, center);
      gl.uniform3fv(uniforms.right, right);
      gl.uniform3fv(uniforms.up, up);
      gl.uniform2f(uniforms.size, width, height);
      gl.uniform2f(uniforms.principal, cx, height - cy);
      gl.uniform1f(uniforms.pixelsPerUnit, scale);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, cursor / 5);
      return {surface, markerCenters: metadata.markerCenters,
        status: `${status} · ${(cursor / 5).toLocaleString()} Gaussian splats in view · SLURPP colors`};
    };
  };
})();
