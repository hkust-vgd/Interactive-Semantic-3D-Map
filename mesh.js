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

  async function loadDecoder() {
    if (!window.MeshoptDecoder) {
      const script = document.createElement('script');
      try {
        await new Promise((resolve, reject) => {
          script.src = 'vendor/meshopt-decoder.js?v=5';
          script.onload = resolve;
          script.onerror = () => reject(new Error('The mesh decoder could not be loaded'));
          document.head.append(script);
        });
      } finally {
        script.remove();
      }
    }
    const decoder = window.MeshoptDecoder;
    if (!decoder?.supported) throw new Error('Mesh requires WebAssembly');
    await decoder.ready;
    return decoder;
  }

  function upload(gl, decoder, bytes, info) {
    const {vertices, triangles, vertexBytes, indexBytes, offset = 0} = info;
    const indexOffset = offset + vertexBytes;
    const elements = triangles * 3;
    if (![vertices, triangles, vertexBytes, indexBytes, offset].every(Number.isInteger) || vertices < 3 ||
        triangles < 1 || vertexBytes < 1 || indexBytes < 1 || offset < 0 || indexOffset + indexBytes > bytes.byteLength) {
      throw new Error('Incomplete mesh section');
    }
    const packedVertices = new Uint8Array(bytes, offset, vertexBytes);
    const packedIndices = new Uint8Array(bytes, indexOffset, indexBytes);
    const points = new Uint8Array(vertices * vertexSize);
    const indices = new Uint8Array(elements * 4);
    decoder.decodeVertexBuffer(points, vertices, vertexSize, packedVertices);
    decoder.decodeIndexBuffer(indices, elements, 4, packedIndices);
    const vao = gl.createVertexArray();
    const vertexBuffer = gl.createBuffer();
    const indexBuffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, points, gl.STATIC_DRAW);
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

  function streamSections(gl, decoder, bytes, index, redraw) {
    const sections = index.map(section => ({
      ...section,
      midpoint: section.low.map((value, axis) => (value + section.high[axis]) / 2),
      half: section.low.map((value, axis) => (section.high[axis] - value) / 2),
      coarse: upload(gl, decoder, bytes, section.overview),
    }));
    const mobile = matchMedia('(pointer: coarse)').matches;
    const detailLimit = mobile ? 720_000 : 930_000;
    const cacheLimit = mobile ? 1_100_000 : 1_850_000;
    const cache = new Map();
    const pending = new Set();
    const failed = new Set();
    let cachedTriangles = 0;

    function load(section) {
      const {key, vertices, triangles, vertexBytes, indexBytes} = section;
      pending.add(key);
      window.loadCoralMeshData(key).then(({bytes, metadata}) => {
        if (metadata?.vertices !== vertices || metadata?.triangles !== triangles ||
            metadata?.vertexBytes !== vertexBytes || metadata?.indexBytes !== indexBytes ||
            bytes.byteLength !== vertexBytes + indexBytes) {
          throw new Error(`Incomplete mesh section ${key}`);
        }
        cache.set(key, upload(gl, decoder, bytes, metadata));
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
        let triangles = visible.reduce((sum, {section}) => sum + section.coarse.triangles, 0);
        for (const {section} of [...visible].sort((a, b) => a.distance - b.distance)) {
          const added = section.triangles - section.coarse.triangles;
          if (triangles + added > detailLimit) continue;
          wanted.add(section.key);
          triangles += added;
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
    const [decoder, {bytes, metadata}] = await Promise.all([loadDecoder(), window.loadCoralMeshData()]);
    if (!metadata?.sections?.length) throw new Error('The mesh section index is missing');
    const {positionLow, positionStep, sections, markerCenters} = metadata;
    const tiling = streamSections(gl, decoder, bytes, sections, redraw);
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
      return {surface, markerCenters, status: `${status} · ${triangles.toLocaleString()} triangles · SLURPP colors`};
    };
  };
})();
