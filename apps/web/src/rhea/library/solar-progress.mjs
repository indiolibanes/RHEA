const turn = 2 * Math.PI;
const tilt = 23.4 * Math.PI / 180;
const globeSize = 96;

export function solarFrame(seconds) {
  const orbit = seconds * turn / 19 - Math.PI / 3;
  return {
    x: Math.cos(orbit),
    y: Math.sin(orbit),
    rotation: (seconds / 5) % 1,
  };
}

export function watchSolarProgress(canvas) {
  const context = canvas?.getContext('2d');
  if (!context) return;
  const { width, height } = canvas;
  const cx = width / 2;
  const cy = height / 2;
  const rx = width * .36;
  const ry = height * .27;
  const sunRadius = width * .115;
  const earthRadius = width * .081;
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

  const glow = context.createRadialGradient(cx, cy, sunRadius * .7, cx, cy, sunRadius * 2.45);
  glow.addColorStop(0, 'rgba(255, 176, 72, .55)');
  glow.addColorStop(.35, 'rgba(250, 123, 44, .19)');
  glow.addColorStop(1, 'rgba(250, 100, 44, 0)');
  const sunlight = context.createRadialGradient(cx - 12, cy - 15, 0, cx, cy, sunRadius);
  sunlight.addColorStop(0, '#fff5c0');
  sunlight.addColorStop(.6, '#ffc05d');
  sunlight.addColorStop(1, '#f77f32');

  let texture;
  let inView = false;
  let animation;
  let started;
  let previous = -Infinity;
  const map = new Image();

  function draw(seconds) {
    const { x, y, rotation } = solarFrame(seconds);
    const dx = x * rx;
    const dy = y * ry;
    const distance = Math.hypot(dx, dy);
    const lightX = -dx / distance;
    const lightY = -dy / distance;
    context.clearRect(0, 0, width, height);
    context.strokeStyle = 'rgba(191, 225, 255, .31)';
    context.lineWidth = 1.5;
    context.beginPath();
    context.ellipse(cx, cy, rx, ry, 0, 0, turn);
    context.stroke();
    context.fillStyle = glow;
    context.fillRect(0, 0, width, height);
    context.fillStyle = sunlight;
    context.beginPath();
    context.arc(cx, cy, sunRadius, 0, turn);
    context.fill();

    for (const { offset, nx, ny, nz, u, v } of pixels) {
      const shade = .22 + .78 * Math.max(0, .88 * (nx * lightX + ny * lightY) + .47 * nz);
      const sample = texture && ((Math.floor(v * texture.height) * texture.width) +
        Math.floor(((u + rotation) % 1) * texture.width)) * 4;
      face.data[offset] = shade * (texture ? texture.data[sample] : 52);
      face.data[offset + 1] = shade * (texture ? texture.data[sample + 1] : 141);
      face.data[offset + 2] = shade * (texture ? texture.data[sample + 2] : 204);
      face.data[offset + 3] = 255;
    }
    surface.putImageData(face, 0, 0);
    context.drawImage(globe, cx + dx - earthRadius, cy + dy - earthRadius, 2 * earthRadius, 2 * earthRadius);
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
