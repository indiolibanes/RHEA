const turn = 2 * Math.PI;
const tilt = 23.4 * Math.PI / 180;
const globeSize = 96;

// The figure is a schematic. In the real Solar System the Sun is about 109 Earths wide and the orbit is about
// 215 solar radii, which would leave an invisible Earth. The Sun stays clearly larger (5 to 1), the orbit stays
// well clear of it and the globe stays legible. Orbit eccentricity is exaggerated (real value 0.017) so that
// the change of distance and speed can be seen. Lengths are fractions of the canvas width.
export const proportions = Object.freeze({
  sun: .14, earth: .028, orbit: .4, eccentricity: .2,
  // Sine of the angle at which the camera looks down on the orbital plane.
  view: .58,
});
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

export function watchSolarProgress(canvas) {
  const context = canvas?.getContext('2d');
  if (!context) return;
  const { width, height } = canvas;
  const cx = width / 2;
  const cy = height / 2;
  const { sun, earth, orbit, eccentricity: e, view } = proportions;
  const radius = width * orbit;
  const flatten = view * Math.sqrt(1 - e * e);
  const depth = Math.sqrt(1 - view * view);
  // The orbit is centred on the canvas; the Sun sits at one focus of it.
  const sunX = cx + e * radius;
  const sunRadius = width * sun;
  const earthRadius = width * earth;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const globe = document.createElement('canvas');
  globe.width = globe.height = globeSize;
  const surface = globe.getContext('2d');
  const face = surface.createImageData(globeSize, globeSize);
  const pixels = [];
  for (let y = 0; y < globeSize; y++) {
    for (let x = 0; x < globeSize; x++) {
      const nx = (x + .5) / globeSize * 2 - 1;
      const ny = (y + .5) / globeSize * 2 - 1;
      const squaredRadius = nx * nx + ny * ny;
      if (squaredRadius >= 1) continue;
      const nz = Math.sqrt(1 - squaredRadius);
      const horizontal = nx * Math.cos(tilt) + ny * Math.sin(tilt);
      const vertical = ny * Math.cos(tilt) - nx * Math.sin(tilt);
      pixels.push({ offset: (y * globeSize + x) * 4, nx, ny, nz,
        u: Math.atan2(horizontal, nz) / turn + .5, v: Math.asin(vertical) / Math.PI + .5 });
    }
  }

  const glow = context.createRadialGradient(sunX, cy, sunRadius * .7, sunX, cy, sunRadius * 2.45);
  glow.addColorStop(0, 'rgba(255, 176, 72, .55)');
  glow.addColorStop(.35, 'rgba(250, 123, 44, .19)');
  glow.addColorStop(1, 'rgba(250, 100, 44, 0)');
  const sunlight = context.createRadialGradient(sunX - sunRadius * .25, cy - sunRadius * .3, 0, sunX, cy, sunRadius);
  sunlight.addColorStop(0, '#fff5c0');
  sunlight.addColorStop(.6, '#ffc05d');
  sunlight.addColorStop(1, '#f77f32');

  let texture;
  let inView = false;
  let animation;
  let started;
  let previous = -Infinity;
  const map = new Image();

  const smooth = (low, high, value) => {
    const t = Math.min(1, Math.max(0, (value - low) / (high - low)));
    return t * t * (3 - 2 * t);
  };

  function drawSun() {
    context.fillStyle = glow;
    context.fillRect(0, 0, width, height);
    context.fillStyle = sunlight;
    context.beginPath();
    context.arc(sunX, cy, sunRadius, 0, turn);
    context.fill();
  }

  function draw(seconds) {
    const { x, y, rotation } = solarFrame(seconds);
    const dx = x * radius;
    const dy = y * radius * view;
    // Unit vector from the Earth to the Sun in view space (x right, y down, z toward the viewer). When the
    // Earth is on the near side the Sun is behind it and the visible face is mostly night.
    const length = Math.hypot(x, y * view, y * depth);
    const lightX = -x / length;
    const lightY = -y * view / length;
    const lightZ = -y * depth / length;
    context.clearRect(0, 0, width, height);
    context.strokeStyle = 'rgba(191, 225, 255, .31)';
    context.lineWidth = 1.5;
    context.beginPath();
    context.ellipse(cx, cy, radius, radius * flatten, 0, 0, turn);
    context.stroke();
    const near = y > 0;
    // A little perspective: the Earth looks larger on the near side of its orbit.
    const size = earthRadius * (1 + .15 * y / Math.sqrt(1 - e * e));
    if (near) drawSun();
    for (const { offset, nx, ny, nz, u, v } of pixels) {
      const shade = .16 + .84 * smooth(-.04, .3, nx * lightX + ny * lightY + nz * lightZ);
      const sample = texture && ((Math.floor(v * texture.height) * texture.width) +
        Math.floor(surfaceLongitude(u, rotation) * texture.width)) * 4;
      face.data[offset] = shade * (texture ? texture.data[sample] : 52);
      face.data[offset + 1] = shade * (texture ? texture.data[sample + 1] : 141);
      face.data[offset + 2] = shade * (texture ? texture.data[sample + 2] : 204);
      face.data[offset + 3] = 255;
    }
    surface.putImageData(face, 0, 0);
    context.drawImage(globe, sunX + dx - size, cy + dy - size, 2 * size, 2 * size);
    if (!near) drawSun();
  }

  function frame(now) {
    started ??= now;
    if (now - previous >= 32) {
      previous = now;
      draw((now - started) / 1000);
    }
    animation = requestAnimationFrame(frame);
  }

  function update() {
    cancelAnimationFrame(animation);
    if (inView && !motion.matches && !document.hidden) animation = requestAnimationFrame(frame);
    else draw(0);
  }

  map.addEventListener('load', () => {
    const buffer = document.createElement('canvas');
    buffer.width = map.naturalWidth;
    buffer.height = map.naturalHeight;
    const image = buffer.getContext('2d');
    image.drawImage(map, 0, 0);
    texture = image.getImageData(0, 0, buffer.width, buffer.height);
    update();
  });
  map.src = '/rhea-ui/earth/blue-marble.webp';
  const observer = new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting;
    update();
  });
  observer.observe(canvas);
  motion.addEventListener('change', update);
  document.addEventListener('visibilitychange', update);
  draw(0);
}
