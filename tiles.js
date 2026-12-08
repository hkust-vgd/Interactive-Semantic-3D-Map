/* Local tile loading for the full-resolution standalone coral map. */
(() => {
  'use strict';

  const stateKey = `alex-taiwan-coral-map:${location.pathname}`;
  let savedState;
  try { savedState = JSON.parse(localStorage.getItem(stateKey)); } catch {}
  window.openai ??= {
    widgetState: savedState,
    async setWidgetState(value) {
      this.widgetState = value;
      try { localStorage.setItem(stateKey, JSON.stringify(value)); } catch {}
    },
  };

  const scripts = new Map();
  window.registerCoralTile = (key, contents) => scripts.get(key)?.(contents);

  async function loadTile(key, count) {
    const script = document.createElement('script');
    const encoded = await new Promise((resolve, reject) => {
      scripts.set(key, resolve);
      script.src = `tiles/${key}.js`;
      script.onerror = () => reject(new Error(`Cannot open tile ${key}`));
      script.onload = () => reject(new Error(`No points in tile ${key}`));
      document.head.append(script);
    }).finally(() => {
      scripts.delete(key);
      script.remove();
    });
    const binary = atob(encoded);
    const compressed = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) compressed[i] = binary.charCodeAt(i);
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
    const bytes = await new Response(stream).arrayBuffer();
    if (bytes.byteLength !== count * 9) throw new Error(`Partial tile ${key}`);
    const encodedPositions = new DataView(bytes, 0, count * 6);
    const positions = new Uint16Array(count * 3);
    const colors = new Uint8Array(bytes, count * 6, count * 3);
    for (let i = 0; i < positions.length; i++) {
      positions[i] = encodedPositions.getUint16(i * 2, true) + (positions[i - 3] || 0);
      colors[i] += colors[i - 3] || 0;
    }
    return {positions, colors};
  }

  window.createCoralTiles = (data, createCloud, disposeCloud, redraw) => {
    const detailLimit = data.sectionPointLimit ?? 14_000_000;
    const cacheLimit = data.sectionPointLimit ? detailLimit * 2 : 20_000_000;
    const parallelLoads = 3;
    let overview;
    let overviewFailed = false;
    let clock = 0;
    let cachePoints = 0;
    let requested = [];
    let wanted = new Set();
    const cache = new Map();
    const pending = new Set();
    const failed = new Set();
    const tiles = data.tiles.map(tile => ({...tile,
      mid: tile.low.map((v, i) => (v + tile.high[i]) * 0.5),
      half: tile.low.map((v, i) => (tile.high[i] - v) * 0.5),
    }));

    function load(meta, key) {
      return loadTile(key, meta.count).then(({positions, colors}) =>
        createCloud(positions, colors, null, meta.low, meta.step));
    }

    load(data.overview, 'overview').then(cloud => {
      overview = cloud;
    }).catch(error => {
      overviewFailed = true;
      console.warn(error.message);
    }).finally(() => redraw('map'));

    function prune() {
      if (cachePoints <= cacheLimit) return;
      const old = [...cache].filter(([key]) => !wanted.has(key)).sort((a, b) => a[1].used - b[1].used);
      for (const [key, entry] of old) {
        disposeCloud(entry.cloud);
        cachePoints -= entry.cloud.count;
        cache.delete(key);
        if (cachePoints <= cacheLimit) break;
      }
    }

    function pump() {
      for (const tile of requested) {
        if (pending.size >= parallelLoads) break;
        if (cache.has(tile.key) || pending.has(tile.key) || failed.has(tile.key)) continue;
        pending.add(tile.key);
        load(tile, tile.key).then(cloud => {
          cache.set(tile.key, {cloud, used: clock});
          cachePoints += cloud.count;
          prune();
        }).catch(error => {
          failed.add(tile.key);
          console.warn(error.message);
        }).finally(() => {
          pending.delete(tile.key);
          redraw('map');
          pump();
        });
      }
    }

    function visibleTiles(view, axes, width, height, scale, cx, cy) {
      const [right, up] = axes;
      const axisDots = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      const absRight = right.map(Math.abs);
      const absUp = up.map(Math.abs);
      return tiles.flatMap(tile => {
        const relative = tile.mid.map((v, i) => v - view.center[i]);
        const x = cx + scale * axisDots(relative, right);
        const y = cy - scale * axisDots(relative, up);
        const rx = scale * axisDots(tile.half, absRight) + 6;
        const ry = scale * axisDots(tile.half, absUp) + 6;
        if (x + rx < 0 || y + ry < 0 || x - rx > width || y - ry > height) return [];
        return [{tile, distance: Math.hypot(x - width / 2, y - height / 2)}];
      });
    }

    return (view, axes, width, height, scale, cx, cy) => {
      clock++;
      const visible = visibleTiles(view, axes, width, height, scale, cx, cy);
      requested = [];
      if (view.zoom >= 3.5) {
        const nearby = [...visible].sort((a, b) => a.distance - b.distance);
        let total = 0;
        for (const {tile} of nearby) {
          if (total + tile.count > detailLimit) continue;
          requested.push(tile);
          total += tile.count;
        }
      }
      wanted = new Set(requested.map(tile => tile.key));
      prune();
      pump();

      const draws = [];
      let fullCount = 0;
      let totalCount = 0;
      let fullPending = false;
      let missingOverview = false;
      for (const {tile} of visible) {
        const detail = wanted.has(tile.key) ? cache.get(tile.key) : null;
        if (detail) {
          detail.used = clock;
          draws.push({cloud: detail.cloud, start: 0, count: tile.count, detail: true});
          fullCount += tile.count;
          totalCount += tile.count;
        } else if (overview) {
          const last = draws.at(-1);
          if (last?.cloud === overview && last.start + last.count === tile.overviewStart) {
            last.count += tile.overviewCount;
          } else {
            draws.push({cloud: overview, start: tile.overviewStart, count: tile.overviewCount});
          }
          totalCount += tile.overviewCount;
        } else {
          missingOverview = true;
        }
        if (!detail && wanted.has(tile.key) && !failed.has(tile.key)) fullPending = true;
      }
      const failedDetail = requested.some(tile => failed.has(tile.key));
      const status = fullPending ? 'Loading full detail…' : failedDetail ? 'Some detail tiles could not be opened'
        : overviewFailed ? 'Extract the entire ZIP to open every tile' : missingOverview ? 'Loading overview…'
        : fullCount && requested.length === visible.length ? 'Full detail in view'
        : fullCount ? 'Full detail near the view center' : 'Overview';
      return {draws, totalCount, fullCount, status, missingOverview};
    };
  };
})();
