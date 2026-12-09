/* Stream the measured reef surface in the same orthographic view as the point map. */
(() => {
  'use strict';
  const vertexSize = 12;
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

  const vertex = `#version 300 es
    layout(location=0) in vec3 packedPosition;
    layout(location=1) in vec3 vertexNormal;
    layout(location=2) in vec3 vertexColor;
    uniform vec3 positionLow, positionStep, center, right, up, front;
    uniform vec4 screen;
    uniform float depthScale;
    out vec3 normal, ink;
    void main() {
      vec3 point = positionLow + packedPosition * positionStep - center;
      gl_Position = vec4(dot(point, right) * screen.x + screen.z,
        dot(point, up) * screen.y + screen.w, -dot(point, front) * depthScale, 1.);
      normal = vertexNormal;
      ink = vertexColor;
    }`;

  const fragment = `#version 300 es
    precision highp float;
    uniform vec3 light;
    in vec3 normal, ink;
    out vec4 pixel;
    void main() {
      float facing = abs(dot(normal, light)) / max(length(normal), .01);
      vec3 linearColor = ink * (.78 + .22 * facing);
      vec3 srgb = mix(1.055 * pow(linearColor, vec3(1. / 2.4)) - .055,
        12.92 * linearColor, lessThanEqual(linearColor, vec3(.0031308)));
      pixel = vec4(srgb, 1.);
    }`;

  function link(gl) {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    return program;
  }

  function upload(gl, bytes, info) {
    const {vertices, triangles, offset = 0} = info;
    const indexOffset = offset + vertices * vertexSize;
    const elements = triangles * 3;
    if (![vertices, triangles, offset].every(Number.isInteger) || vertices < 3 || triangles < 1 ||
        offset < 0 || offset % 4 || indexOffset + elements * 4 > bytes.byteLength) {
      throw new Error('Incomplete mesh section');
    }
    const indices = new Uint32Array(bytes, indexOffset, elements);
    let index = 0;
    for (let i = 0; i < indices.length; i++) {
      index = (index + indices[i]) >>> 0;
      if (index >= vertices) throw new Error('Invalid mesh index');
      indices[i] = index;
    }
    const vao = gl.createVertexArray();
    const vertexBuffer = gl.createBuffer();
    const indexBuffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(bytes, offset, vertices * vertexSize), gl.STATIC_DRAW);
    for (const [location, type, normalized, fieldOffset] of [
      [0, gl.UNSIGNED_SHORT, false, 0], [1, gl.BYTE, true, 6], [2, gl.UNSIGNED_BYTE, true, 9],
    ]) {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, 3, type, normalized, vertexSize, fieldOffset);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return {vao, vertexBuffer, indexBuffer, triangles, elements};
  }

  function streamSections(gl, bytes, index, redraw) {
    const sections = index.map(section => ({
      ...section,
      midpoint: section.low.map((value, axis) => (value + section.high[axis]) / 2),
      half: section.low.map((value, axis) => (section.high[axis] - value) / 2),
      coarse: upload(gl, bytes, section.overview),
    }));
    const mobile = matchMedia('(pointer: coarse)').matches;
    const detailLimit = mobile ? 720_000 : 930_000;
    const cacheLimit = mobile ? 1_100_000 : 1_850_000;
    const cache = new Map();
    const pending = new Set();
    const failed = new Set();
    let cachedTriangles = 0;

    function load(section) {
      const {key, vertices, triangles} = section;
      pending.add(key);
      window.loadCoralMeshData(key).then(({bytes, metadata}) => {
        if (metadata?.vertices !== vertices || metadata?.triangles !== triangles ||
            bytes.byteLength !== vertices * vertexSize + triangles * 12) {
          throw new Error(`Incomplete mesh section ${key}`);
        }
        cache.set(key, upload(gl, bytes, metadata));
        cachedTriangles += triangles;
      }).catch(error => {
        failed.add(key);
        console.warn(error.message);
      }).finally(() => {
        pending.delete(key);
        redraw();
      });
    }

    return (width, height, center, axes, scale, cx, cy) => {
      const [right, up] = axes;
      const absRight = right.map(Math.abs);
      const absUp = up.map(Math.abs);
      const x = dot(center, right) + (width / 2 - cx) / scale;
      const y = dot(center, up) + (cy - height / 2) / scale;
      const halfWidth = width / (2 * scale);
      const halfHeight = height / (2 * scale);
      const visible = [];
      for (const section of sections) {
        const dx = dot(section.midpoint, right) - x;
        const dy = dot(section.midpoint, up) - y;
        if (Math.abs(dx) > halfWidth + dot(section.half, absRight) ||
            Math.abs(dy) > halfHeight + dot(section.half, absUp)) continue;
        visible.push({section, distance: Math.hypot(dx, dy)});
      }

      const wanted = new Set();
      if (halfWidth < 5.5) {
        let triangles = 0;
        for (const {section} of [...visible].sort((a, b) => a.distance - b.distance)) {
          if (triangles && triangles + section.triangles > detailLimit) continue;
          wanted.add(section.key);
          triangles += section.triangles;
          if (cache.has(section.key)) {
            const item = cache.get(section.key);
            cache.delete(section.key);
            cache.set(section.key, item);
          } else if (pending.size < 2 && !pending.has(section.key) && !failed.has(section.key)) {
            load(section);
          }
        }
      }
      for (const key of failed) {
        if (!wanted.has(key)) failed.delete(key);
      }
      for (const [key, item] of cache) {
        if (cachedTriangles <= cacheLimit) break;
        if (wanted.has(key)) continue;
        gl.deleteVertexArray(item.vao);
        gl.deleteBuffer(item.vertexBuffer);
        gl.deleteBuffer(item.indexBuffer);
        cache.delete(key);
        cachedTriangles -= item.triangles;
      }
      const draws = visible.map(({section}) =>
        (wanted.has(section.key) ? cache.get(section.key) : null) ?? section.coarse);
      const missing = [...wanted].filter(key => !cache.has(key));
      const status = missing.some(key => !failed.has(key)) ? 'Loading mesh detail…'
        : missing.length ? 'Some mesh detail could not be loaded'
        : wanted.size ? 'Mesh detail' : 'Mesh overview';
      return {draws, status};
    };
  }

  window.createCoralMesh = async redraw => {
    const surface = document.createElement('canvas');
    const gl = surface.getContext('webgl2', {antialias: false, preserveDrawingBuffer: true});
    if (!gl) throw new Error('Mesh requires WebGL 2');
    const program = link(gl);
    const {bytes, metadata} = await window.loadCoralMeshData();
    if (!metadata?.sections?.length) throw new Error('The mesh section index is missing');
    const {positionLow, positionStep, sections} = metadata;
    const tiling = streamSections(gl, bytes, sections, redraw);
    const uniforms = Object.fromEntries(['positionLow', 'positionStep', 'center', 'right', 'up', 'front',
      'screen', 'depthScale', 'light'].map(name => [name, gl.getUniformLocation(program, name)]));
    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    gl.uniform3fv(uniforms.positionLow, positionLow);
    gl.uniform3fv(uniforms.positionStep, positionStep);
    gl.uniform1f(uniforms.depthScale, 1 / (65_535 * Math.hypot(...positionStep) * 1.1));

    return (width, height, center, axes, scale, cx, cy) => {
      if (gl.isContextLost()) return null;
      if (surface.width !== width || surface.height !== height) {
        surface.width = width;
        surface.height = height;
      }
      const {draws, status} = tiling(width, height, center, axes, scale, cx, cy);
      const [right, up, front] = axes;
      const light = front.map((value, axis) => .87 * value + .4 * up[axis] - .29 * right[axis]);
      gl.viewport(0, 0, width, height);
      gl.uniform3fv(uniforms.center, center);
      gl.uniform3fv(uniforms.right, right);
      gl.uniform3fv(uniforms.up, up);
      gl.uniform3fv(uniforms.front, front);
      gl.uniform3fv(uniforms.light, light);
      gl.uniform4f(uniforms.screen, 2 * scale / width, 2 * scale / height, 2 * cx / width - 1, 1 - 2 * cy / height);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      let triangles = 0;
      for (const item of draws) {
        gl.bindVertexArray(item.vao);
        gl.drawElements(gl.TRIANGLES, item.elements, gl.UNSIGNED_INT, 0);
        triangles += item.triangles;
      }
      return {surface, status: `${status} · ${triangles.toLocaleString()} triangles · SLURPP colors`};
    };
  };
})();
