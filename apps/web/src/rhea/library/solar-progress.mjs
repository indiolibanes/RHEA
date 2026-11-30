export const turn = 2 * Math.PI;
export const tilt = 23.44 * Math.PI / 180;
const globeSize = 96;

// Scene coordinates are fractions of the viewport width.
export const proportions = Object.freeze({ sun: .114, earth: .027, orbit: .405, eccentricity: .0167, view: .62 });
const astronomicalUnitKm = 149_597_870.7;
const sunRadiusKm = 695_700;
const earthRadiusKm = 6371;
export const trueRadii = Object.freeze({
  sun: proportions.orbit * sunRadiusKm / astronomicalUnitKm,
  earth: proportions.orbit * earthRadiusKm / astronomicalUnitKm,
});
export const sunX = proportions.orbit * proportions.eccentricity;
export const aspect = 416 / 320;
export const orbitSegments = 240;
export const earthMap = '/rhea-ui/earth/blue-marble.webp';
// Seconds of one orbit and of one turn on its axis (about ten days per year; the real ratio is 366).
export const year = 24;
export const day = 2.5;

// Earth relative to the Sun in the orbital plane, in units of the semi-major axis: x to the right, y positive
// toward the viewer (negative on the far side). Kepler's equation gives the faster pass near the Sun, and the
// orbit runs counter-clockwise seen from the north, as the Earth does.
export function solarFrame(seconds) {
  const { eccentricity: e } = proportions;
  // Start with a lit face, including when the panel shows a still frame for reduced motion.
  const mean = seconds * turn / year + Math.PI / 8;
  let anomaly = mean + e * Math.sin(mean);
  for (let i = 0; i < 8; i++) {
    anomaly -= (anomaly - e * Math.sin(anomaly) - mean) / (1 - e * Math.cos(anomaly));
  }
  return {
    x: Math.cos(anomaly) - e,
    y: -Math.sqrt(1 - e * e) * Math.sin(anomaly),
    rotation: (seconds / day) % 1,
  };
}

// Longitude (0 to 1) seen at a point of the disc. The Earth turns eastward, so features drift to the right of
// the visible face as the rotation grows.
export const surfaceLongitude = (u, rotation) => (((u - rotation) % 1) + 1) % 1;

export function orbitPoint(fraction) {
  const { orbit, view } = proportions;
  const { x, y } = solarFrame(fraction * year);
  return [sunX + x * orbit, -y * orbit * view, y * orbit * Math.sqrt(1 - view * view)];
}

function canvasScene(canvas, invalidate) {
  const context = canvas.getContext('2d');
  if (!context) return () => {};
  const { width, height } = canvas;
  const cx = width / 2;
  const cy = height / 2;
  const sx = cx + sunX * width;
  const globe = document.createElement('canvas');
  globe.width = globe.height = globeSize;
  const surface = globe.getContext('2d');
  const face = surface.createImageData(globeSize, globeSize);
  const pixels = [];
  for (let y = 0; y < globeSize; y++) {
    for (let x = 0; x < globeSize; x++) {
      const nx = (x + .5) / globeSize * 2 - 1;
      const ny = (y + .5) / globeSize * 2 - 1;
      if (nx * nx + ny * ny >= 1) continue;
      const nz = Math.sqrt(1 - nx * nx - ny * ny);
      const horizontal = nx * Math.cos(tilt) + ny * Math.sin(tilt);
      const vertical = ny * Math.cos(tilt) - nx * Math.sin(tilt);
      pixels.push({ offset: (y * globeSize + x) * 4, nx, ny, nz,
        u: Math.atan2(horizontal, nz) / turn + .5, v: .5 - Math.asin(-vertical) / Math.PI });
    }
  }

  let texture;
  const map = new Image();
  map.addEventListener('load', () => {
    const buffer = document.createElement('canvas');
    buffer.width = map.naturalWidth;
    buffer.height = map.naturalHeight;
    const image = buffer.getContext('2d');
    image.drawImage(map, 0, 0);
    texture = image.getImageData(0, 0, buffer.width, buffer.height);
    invalidate();
  });
  map.src = earthMap;

  function dot(x, y, radius, color) {
    context.fillStyle = color;
    context.beginPath();
    context.arc(x, y, radius, 0, turn);
    context.fill();
  }

  function trace(fraction) {
    context.beginPath();
    const length = Math.ceil(fraction * orbitSegments);
    for (let i = 0; i <= length; i++) {
      const [x, y] = orbitPoint(Math.min(fraction, i / orbitSegments));
      context.lineTo(cx + x * width, cy - y * width);
    }
    context.stroke();
  }

  return ({ fraction, rotation, trueScale }) => {
    const [x, y, z] = orbitPoint(fraction);
    const ex = cx + x * width;
    const ey = cy - y * width;
    context.clearRect(0, 0, width, height);
    context.strokeStyle = '#becee980';
    trace(1);
    context.strokeStyle = '#7dd7ff';
    trace(fraction);

    const radii = trueScale ? trueRadii : proportions;
    const r = radii.sun * width;
    if (trueScale) {
      context.strokeStyle = '#ebf5ffb3';
      for (const [x, y] of [[sx, cy], [ex, ey]]) {
        context.beginPath();
        context.arc(x, y, 5, 0, turn);
        context.stroke();
      }
      dot(sx, cy, r, '#ffca7d');
      dot(ex, ey, radii.earth * width, '#bceaff');
      return;
    }

    const halo = context.createRadialGradient(sx, cy, r * .75, sx, cy, r * 2.4);
    halo.addColorStop(0, '#f693565e');
    halo.addColorStop(.4, '#e8814329');
    halo.addColorStop(1, '#e8814300');
    dot(sx, cy, r * 2.4, halo);
    const photosphere = context.createRadialGradient(sx, cy, 0, sx, cy, r);
    photosphere.addColorStop(0, '#fff0b0');
    photosphere.addColorStop(.7, '#ffbf69');
    photosphere.addColorStop(1, '#d26637');
    dot(sx, cy, r, photosphere);

    const lx = sunX - x;
    const lightLength = Math.hypot(lx, y, z);
    for (const { offset, nx, ny, nz, u, v } of pixels) {
      const shade = .22 + .78 * Math.max(0, (nx * lx + ny * y - nz * z) / lightLength);
      const sample = texture && ((Math.floor(v * texture.height) * texture.width) +
        Math.floor(surfaceLongitude(u, rotation) * texture.width)) * 4;
      face.data[offset] = shade * (texture ? texture.data[sample] : 52);
      face.data[offset + 1] = shade * (texture ? texture.data[sample + 1] : 141);
      face.data[offset + 2] = shade * (texture ? texture.data[sample + 2] : 204);
      face.data[offset + 3] = 255;
    }
    surface.putImageData(face, 0, 0);
    const size = radii.earth * width;
    context.drawImage(globe, ex - size, ey - size, 2 * size, 2 * size);
  };
}

export function watchSolarProgress(figure) {
  const fallback = figure.querySelector('canvas');
  const sky = fallback.parentElement;
  const toggle = figure.querySelector('button');
  const scale = figure.querySelector('[data-solar-scale]');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const state = { fraction: 0, rotation: 0, trueScale: false };
  let inView = false;
  let running = false;
  let pending = false;
  let webgl;
  let animation;
  let previous;

  const paintFallback = canvasScene(fallback, () => {
    if (inView && !webgl) paintFallback(state);
  });

  function draw() {
    if (!inView || document.hidden) return;
    if (webgl) webgl.draw(state);
    else paintFallback(state);
  }

  function tick(now) {
    if (previous === undefined) previous = now;
    if (now - previous >= 32) {
      state.rotation = (state.rotation + (now - previous) / (1000 * day)) % 1;
      previous = now;
      draw();
    }
    animation = requestAnimationFrame(tick);
  }

  function schedule() {
    cancelAnimationFrame(animation);
    previous = undefined;
    draw();
    if (running && inView && !document.hidden && !motion.matches && !state.trueScale) {
      animation = requestAnimationFrame(tick);
    }
  }

  async function loadScene() {
    pending = true;
    const canvas = document.createElement('canvas');
    try {
      const context = canvas.getContext('webgl2', { alpha: true, antialias: true });
      if (!context) return;
      const { solarScene } = await import('./solar-scene.mjs');
      webgl = solarScene(canvas, context, draw);
      sky.append(canvas);
      canvas.addEventListener('webglcontextlost', () => {
        webgl?.dispose();
        webgl = undefined;
        canvas.remove();
        fallback.hidden = false;
        schedule();
      }, { once: true });
      fallback.hidden = true;
      draw();
    } catch {
      webgl?.dispose();
      webgl = undefined;
      canvas.remove();
      fallback.hidden = false;
      draw();
    }
  }

  const observer = new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting;
    schedule();
    if (inView && !pending) void loadScene();
  });
  observer.observe(figure);
  toggle.addEventListener('click', () => {
    state.trueScale = !state.trueScale;
    toggle.setAttribute('aria-pressed', String(state.trueScale));
    scale.textContent = state.trueScale ? 'Raios e distância à mesma escala' : 'Astros ampliados';
    schedule();
  });
  motion.addEventListener('change', schedule);
  document.addEventListener('visibilitychange', schedule);

  return (fraction = state.fraction, moving) => {
    const verified = Math.max(0, Math.min(1, fraction));
    if (verified === state.fraction && moving === running) return;
    state.fraction = verified;
    running = moving;
    schedule();
  };
}
