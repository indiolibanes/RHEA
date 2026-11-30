export const turn = 2 * Math.PI;
export const tilt = 23.44 * Math.PI / 180;
const globeSize = 96;

// Scene coordinates are fractions of the viewport width.
export const proportions = Object.freeze({ sun: .114, earth: .027, orbit: .405, eccentricity: .18, view: .62 });
const astronomicalUnitKm = 149_597_870.7;
const sunRadiusKm = 695_700;
const earthRadiusKm = 6371;
export const trueRadii = Object.freeze({
  sun: proportions.orbit * sunRadiusKm / astronomicalUnitKm,
  earth: proportions.orbit * earthRadiusKm / astronomicalUnitKm,
});
export const realEccentricity = .0167;
export const solarFocus = trueScale => proportions.orbit * (trueScale ? realEccentricity : proportions.eccentricity);
export const aspect = 416 / 320;
export const orbitSegments = 240;
export const earthMap = '/rhea-ui/earth/blue-marble.webp';
// Presentation speeds; axial rotation is independent of the reconstruction.
export const spinSeconds = { earth: 7, sun: 13 };
const orbitTransitionMs = 900;
const idleSpin = .4;
const fallbackSunspots = [[-.2, -.27, .05], [-.31, -.24, .025], [2.5, .32, .045], [4.6, -.14, .038]];

// Earth relative to the Sun in the orbital plane, in units of the semi-major axis: x to the right, y positive
// toward the viewer (negative on the far side). Kepler's equation gives the faster pass near the Sun, and the
// orbit runs counter-clockwise seen from the north, as the Earth does.
export function solarFrame(fraction, e = realEccentricity) {
  // Start with a lit face, including when the panel shows a still frame for reduced motion.
  const mean = fraction * turn + Math.PI / 8;
  let anomaly = mean + e * Math.sin(mean);
  for (let i = 0; i < 8; i++) {
    anomaly -= (anomaly - e * Math.sin(anomaly) - mean) / (1 - e * Math.cos(anomaly));
  }
  return {
    x: Math.cos(anomaly) - e,
    y: -Math.sqrt(1 - e * e) * Math.sin(anomaly),
  };
}

// Longitude (0 to 1) seen at a point of the disc. The Earth turns eastward, so features drift to the right of
// the visible face as the rotation grows.
export const surfaceLongitude = (u, rotation) => (((u - rotation) % 1) + 1) % 1;

export function orbitPoint(fraction, trueScale) {
  const { orbit, view, eccentricity } = proportions;
  const { x, y } = solarFrame(fraction, trueScale ? realEccentricity : eccentricity);
  return [solarFocus(trueScale) + x * orbit, -y * orbit * view, y * orbit * Math.sqrt(1 - view * view)];
}

function canvasScene(canvas, invalidate) {
  const context = canvas.getContext('2d');
  if (!context) return () => {};
  const { width, height } = canvas;
  const cx = width / 2;
  const cy = height / 2;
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

  function trace(fraction, trueScale) {
    context.beginPath();
    const length = Math.ceil(fraction * orbitSegments);
    for (let i = 0; i <= length; i++) {
      const [x, y] = orbitPoint(Math.min(fraction, i / orbitSegments), trueScale);
      context.lineTo(cx + x * width, cy - y * width);
    }
    context.stroke();
  }

  return ({ fraction, spin, trueScale }) => {
    const sunX = solarFocus(trueScale);
    const sx = cx + sunX * width;
    const [x, y, z] = orbitPoint(fraction, trueScale);
    const ex = cx + x * width;
    const ey = cy - y * width;
    context.clearRect(0, 0, width, height);
    context.strokeStyle = '#becee980';
    trace(1, trueScale);
    context.strokeStyle = '#7dd7ff';
    trace(fraction, trueScale);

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
    const phase = ((spin % spinSeconds.sun) / spinSeconds.sun) * turn;
    for (const [offset, latitude, size] of fallbackSunspots) {
      const longitude = phase + offset;
      const facing = Math.cos(longitude);
      if (facing > .08) {
        const alpha = .6 * Math.min(1, facing * 3);
        dot(sx + r * Math.sin(longitude) * Math.sqrt(1 - latitude ** 2), cy + r * latitude,
          r * size * Math.sqrt(facing), 'rgba(90, 30, 16, ' + alpha + ')');
      }
    }

    const rotation = (spin % spinSeconds.earth) / spinSeconds.earth;
    const lx = sunX - x;
    const lightLength = Math.hypot(lx, y, z);
    for (const { offset, nx, ny, nz, u, v } of pixels) {
      const incidence = (nx * lx + ny * y - nz * z) / lightLength;
      const lit = Math.min(1, Math.max(0, (incidence + .08) / .4));
      const shade = .12 + .88 * lit * lit * (3 - 2 * lit);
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
    // Thin blue veil of atmosphere, brighter toward the Sun.
    const veil = context.createRadialGradient(ex, ey, size * .9, ex, ey, size * 1.16);
    veil.addColorStop(0, '#5aaaff00');
    veil.addColorStop(.35, '#5aaaff66');
    veil.addColorStop(1, '#5aaaff00');
    context.save();
    context.globalAlpha = .75;
    dot(ex, ey, size * 1.16, veil);
    context.restore();

  };
}

export function watchSolarProgress(figure) {
  const fallback = figure.querySelector('canvas');
  const sky = fallback.parentElement;
  const toggle = figure.querySelector('[data-solar-toggle]');
  const scale = figure.querySelector('[data-solar-scale]');
  const tools = figure.querySelector('[data-solar-controls]');
  const views = tools.querySelectorAll('[data-solar-view]');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const state = { fraction: 0, spin: 0, trueScale: false, view: 'system' };
  let verified;
  let transition;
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
    previous ??= now;
    if (now - previous >= 32) {
      // The bodies keep turning when the copy is paused or finished, only more slowly.
      state.spin += (now - previous) / 1000 * (running ? 1 : idleSpin);
      previous = now;
      if (transition) {
        transition.started ??= now;
        const amount = Math.min(1, (now - transition.started) / orbitTransitionMs);
        const eased = amount * amount * (3 - 2 * amount);
        state.fraction = transition.from + (verified - transition.from) * eased;
        if (amount === 1) transition = undefined;
      }
      draw();
    }
    if (canAnimate()) animation = requestAnimationFrame(tick);
  }

  function canAnimate() {
    return inView && !document.hidden && !motion.matches && (transition || !state.trueScale || state.view !== 'system');
  }

  function schedule() {
    cancelAnimationFrame(animation);
    previous = undefined;
    if (!inView || motion.matches || document.hidden) {
      state.fraction = verified ?? 0;
      transition = undefined;
    }
    draw();
    if (canAnimate()) animation = requestAnimationFrame(tick);
  }

  function showControls(enabled) {
    tools.hidden = !enabled;
    if (enabled) sky.removeAttribute('aria-hidden');
    if (!enabled) {
      sky.setAttribute('aria-hidden', 'true');
      state.view = 'system';
      for (const button of views) button.setAttribute('aria-pressed', String(button.dataset.solarView === state.view));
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
      showControls(true);
      canvas.addEventListener('webglcontextlost', () => {
        if (canvas === document.activeElement || tools.contains(document.activeElement)) toggle.focus();
        webgl?.dispose();
        webgl = undefined;
        canvas.remove();
        fallback.hidden = false;
        showControls(false);
        schedule();
      }, { once: true });
      fallback.hidden = true;
      draw();
    } catch {
      webgl?.dispose();
      webgl = undefined;
      canvas.remove();
      fallback.hidden = false;
      showControls(false);
      schedule();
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
    scale.textContent = state.trueScale ? 'Raios e distância à mesma escala' : 'Astros e excentricidade ampliados';
    schedule();
  });
  tools.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || !webgl) return;
    if (button.dataset.solarView) {
      state.view = button.dataset.solarView;
      for (const view of views) view.setAttribute('aria-pressed', String(view === button));
      webgl.resetView();
      schedule();
    } else if (button.dataset.solarZoom) {
      webgl.zoom(button.dataset.solarZoom === 'in');
    }
  });
  motion.addEventListener('change', schedule);
  document.addEventListener('visibilitychange', schedule);

  return (fraction = verified ?? 0, phase) => {
    const moving = phase === 'running';
    const next = Math.max(0, Math.min(1, fraction));
    if (next === verified && moving === running) return;
    const advancing = moving || (phase === 'done' && next === 1);
    if (next > state.fraction && verified !== undefined && advancing && inView && !motion.matches) {
      transition = { from: state.fraction };
    } else {
      state.fraction = next;
      transition = undefined;
    }
    verified = next;
    running = moving;
    schedule();
  };
}
