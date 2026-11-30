import {
  AdditiveBlending, AmbientLight, BufferGeometry, DirectionalLight, Float32BufferAttribute,
  Group, Line, LineBasicMaterial, Mesh, MeshBasicMaterial, MeshLambertMaterial, OrthographicCamera, PlaneGeometry,
  RingGeometry, Scene, ShaderMaterial, SphereGeometry, SRGBColorSpace, TextureLoader, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { aspect, earthMap, orbitPoint, orbitSegments, proportions, solarFocus, spinSeconds, tilt, trueRadii, turn } from './solar-progress.mjs';

const sunMaterial = () => new ShaderMaterial({
  vertexShader: `
    varying vec3 surface;
    varying vec3 facing;
    void main() {
      surface = normal;
      facing = normalMatrix * normal;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: `
    varying vec3 surface;
    varying vec3 facing;
    float hash(vec3 cell) {
      cell = fract(cell * .3183099 + .1) * 17.0;
      return fract(cell.x * cell.y * cell.z * (cell.x + cell.y + cell.z));
    }
    float grain(vec3 p) {
      vec3 n = floor(p);
      vec3 f = smoothstep(vec3(0.0), vec3(1.0), fract(p));
      return mix(mix(mix(hash(n), hash(n + vec3(1,0,0)), f.x),
                     mix(hash(n + vec3(0,1,0)), hash(n + vec3(1,1,0)), f.x), f.y),
                 mix(mix(hash(n + vec3(0,0,1)), hash(n + vec3(1,0,1)), f.x),
                     mix(hash(n + vec3(0,1,1)), hash(n + vec3(1,1,1)), f.x), f.y), f.z);
    }
    float spot(vec3 n, vec3 center, float radius, float grainValue) {
      float distanceToCenter = distance(n, normalize(center));
      float edge = radius + .02 * (grainValue - .5);
      float penumbra = 1.0 - smoothstep(edge * .52, edge, distanceToCenter);
      float umbra = 1.0 - smoothstep(edge * .23, edge * .55, distanceToCenter);
      return .38 * penumbra + .58 * umbra;
    }
    void main() {
      vec3 n = normalize(surface);
      float granules = .34 * grain(n * 7.0) + .33 * grain(n * 25.0) + .33 * grain(n * 71.0);
      float limb = smoothstep(0.0, 1.0, normalize(facing).z);
      vec3 ochre = vec3(.57, .115, .025);
      vec3 gold = vec3(1.0, .79, .39);
      vec3 photosphere = mix(ochre, gold, .34 * limb + .66 * granules);
      float spots = spot(n, vec3(-.26, .29, .94), .12, granules)
                  + spot(n, vec3(-.40, .31, .85), .061, granules)
                  + spot(n, vec3(.48, -.25, -.85), .105, granules)
                  + spot(n, vec3(.97, .21, .06), .085, granules)
                  + spot(n, vec3(-.86, -.32, -.42), .10, granules);
      gl_FragColor = vec4(mix(photosphere, vec3(.045, .009, .003), min(spots, 1.0)), 1.0);
      #include <colorspace_fragment>
    }`,
});

const coronaMaterial = () => new ShaderMaterial({
  transparent: true,
  depthWrite: false,
  blending: AdditiveBlending,
  vertexShader: `
    varying vec2 point;
    void main() {
      point = uv * 2.0 - 1.0;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: `
    varying vec2 point;
    void main() {
      float radius = length(point);
      float angle = atan(point.y, point.x);
      float rays = .72 + .17 * sin(angle * 9.0 + radius * 10.0) + .1 * sin(angle * 17.0 - radius * 18.0);
      float glow = exp(-7.3 * max(radius - .39, 0.0)) * (1.0 - smoothstep(.69, 1.0, radius));
      gl_FragColor = vec4(1.0, .30, .075, glow * rays * .49);
      #include <colorspace_fragment>
    }`,
});

const airMaterial = () => new ShaderMaterial({
  uniforms: { towardSun: { value: new Vector3() } },
  transparent: true,
  depthWrite: false,
  blending: AdditiveBlending,
  vertexShader: `
    varying vec3 facing;
    void main() {
      facing = normalMatrix * normal;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: `
    uniform vec3 towardSun;
    varying vec3 facing;
    void main() {
      vec3 n = normalize(facing);
      float rim = pow(1.0 - max(n.z, 0.0), 3.0);
      float sunlight = smoothstep(-.24, .62, dot(towardSun, n));
      gl_FragColor = vec4(.12, .47, 1.0, rim * (.22 + .6 * sunlight));
      #include <colorspace_fragment>
    }`,
});

export function solarScene(canvas, context, invalidate) {
  const renderer = new WebGLRenderer({ canvas, context, alpha: true, antialias: true });
  const scene = new Scene();
  const camera = new OrthographicCamera(-.5, .5, .5 / aspect, -.5 / aspect, .1, 4);
  camera.position.z = 2;

  const controls = new OrbitControls(camera, canvas);
  controls.enablePan = false;
  controls.rotateSpeed = .8;
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', 'Cena 3D do Sol e da Terra');
  canvas.setAttribute('aria-describedby', 'enrich-activity-earth-help');

  let repaint;
  controls.addEventListener('change', () => {
    cancelAnimationFrame(repaint);
    repaint = requestAnimationFrame(invalidate);
  });
  canvas.addEventListener('keydown', event => {
    const step = Math.PI / 12;
    switch (event.key) {
      case 'ArrowLeft': controls.rotateLeft(step); break;
      case 'ArrowRight': controls.rotateLeft(-step); break;
      case 'ArrowUp': controls.rotateUp(step); break;
      case 'ArrowDown': controls.rotateUp(-step); break;
      case '+': controls.dollyIn(.8); break;
      case '-': controls.dollyOut(.8); break;
      default: return;
    }
    event.preventDefault();
  });

  const sphere = new SphereGeometry(1, 64, 40);
  const sun = new Mesh(sphere, sunMaterial());
  const corona = new Mesh(new PlaneGeometry(1, 1), coronaMaterial());

  const earth = new Group();
  const axis = new Group();
  axis.rotation.set(Math.asin(proportions.view), 0, -tilt);
  const surface = new Mesh(sphere, new MeshLambertMaterial({ color: '#448cba' }));
  surface.rotation.y = -Math.PI / 2;
  axis.add(surface);
  const atmosphere = new Mesh(sphere, airMaterial());
  atmosphere.scale.setScalar(1.045);
  earth.add(axis, atmosphere);

  const light = new DirectionalLight('#fff1df', 2.6);
  const ambient = new AmbientLight('#97b5df', 1.15);
  const coordinates = new Float32Array((orbitSegments + 1) * 3);
  const geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(coordinates, 3));
  const traceGeometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(coordinates, 3));
  const orbit = new Line(geometry, new LineBasicMaterial({ color: '#a3bdd6', transparent: true, opacity: .49 }));
  const trace = new Line(traceGeometry, new LineBasicMaterial({ color: '#83dbff' }));
  trace.position.z = .0001;

  const markerGeometry = new RingGeometry(.0105, .012, 36);
  const sunMarker = new Mesh(markerGeometry, new MeshBasicMaterial({ color: '#ffd39a' }));
  const earthMarker = new Mesh(markerGeometry, new MeshBasicMaterial({ color: '#bdeeff' }));
  scene.add(sun, corona, earth, light, light.target, ambient, orbit, trace, sunMarker, earthMarker);

  let disposed = false;
  const map = new TextureLoader().load(earthMap, texture => {
    if (disposed) return;
    texture.colorSpace = SRGBColorSpace;
    surface.material.map = texture;
    surface.material.color.set('#ffffff');
    surface.material.needsUpdate = true;
    invalidate();
  });
  let width;
  let height;
  let lastIndex;
  let lastFraction;
  let lastScale;
  let lastView;
  const center = new Vector3();
  const offset = new Vector3();
  const cameraDirection = new Vector3();
  const resize = new ResizeObserver(invalidate);
  resize.observe(canvas);

  function moveCamera(view, radii, reset) {
    if (view === 'system') center.set(0, 0, 0);
    else center.copy(view === 'sun' ? sun.position : earth.position);
    if (reset) {
      const zoom = view === 'system' ? 1 : .235 / radii[view];
      controls.minZoom = zoom * (view === 'system' ? .75 : .55);
      controls.maxZoom = zoom * (view === 'system' ? 8 : 2.8);
      camera.zoom = zoom;
      camera.updateProjectionMatrix();
      offset.set(0, .12, 2);
      if (view === 'earth') {
        // Start on the sunlit hemisphere. Keep the chosen angle as Earth follows its orbit.
        offset.copy(light.position).normalize().add(new Vector3(0, .28, .35)).setLength(2);
      }
    } else {
      offset.copy(camera.position).sub(controls.target);
    }
    controls.target.copy(center);
    camera.position.copy(center).add(offset);
    controls.update();
    camera.updateMatrixWorld();
  }

  function drawOrbit(fraction, trueScale, scaleChanged) {
    const path = geometry.attributes.position;
    const completed = traceGeometry.attributes.position;
    if (scaleChanged) {
      for (let i = 0; i <= orbitSegments; i++) {
        path.setXYZ(i, ...orbitPoint(i / orbitSegments, trueScale));
      }
      path.needsUpdate = true;
      completed.array.set(path.array);
      geometry.computeBoundingSphere();
      traceGeometry.computeBoundingSphere();
    } else if (lastIndex !== undefined) {
      completed.copyAt(lastIndex, path, lastIndex);
    }
    const index = Math.ceil(fraction * orbitSegments);
    completed.setXYZ(index, earth.position.x, earth.position.y, earth.position.z);
    completed.needsUpdate = true;
    traceGeometry.setDrawRange(0, index + 1);
    lastIndex = index;
    lastFraction = fraction;
  }

  return {
    zoom(closer) {
      if (closer) controls.dollyIn(.8);
      else controls.dollyOut(.8);
    },
    resetView() { lastView = undefined; },
    draw({ fraction, spin, trueScale, view }) {
      const { clientWidth, clientHeight } = canvas;
      if (!clientWidth || !clientHeight) return;
      if (width !== clientWidth || height !== clientHeight) {
        width = clientWidth;
        height = clientHeight;
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
        renderer.setSize(width, height, false);
        camera.top = .5 * height / width;
        camera.bottom = -camera.top;
        camera.updateProjectionMatrix();
      }

      const scaleChanged = lastScale !== trueScale;
      const radii = trueScale ? trueRadii : proportions;
      const system = view === 'system';
      sun.position.x = solarFocus(trueScale);
      earth.position.set(...orbitPoint(fraction, trueScale));
      sun.scale.setScalar(radii.sun);
      earth.scale.setScalar(radii.earth);
      sun.rotation.set(Math.asin(proportions.view), ((spin % spinSeconds.sun) / spinSeconds.sun) * turn, -.126, 'XZY');
      surface.rotation.y = -Math.PI / 2 + ((spin % spinSeconds.earth) / spinSeconds.earth) * turn;
      light.position.copy(sun.position).sub(earth.position);

      if (scaleChanged || lastFraction !== fraction) drawOrbit(fraction, trueScale, scaleChanged);
      moveCamera(view, radii, scaleChanged || lastView !== view);
      lastScale = trueScale;
      lastView = view;

      sun.visible = view !== 'earth';
      earth.visible = view !== 'sun';
      orbit.visible = trace.visible = system;
      sunMarker.visible = earthMarker.visible = system && trueScale;
      corona.visible = sun.visible && (!system || !trueScale);
      atmosphere.visible = !system || !trueScale;
      ambient.intensity = view === 'earth' ? 1.85 : 1.15;

      atmosphere.material.uniforms.towardSun.value.copy(light.position).transformDirection(camera.matrixWorldInverse);
      camera.getWorldDirection(cameraDirection).negate();
      corona.position.copy(sun.position).addScaledVector(cameraDirection, -radii.sun * 1.1);
      corona.scale.setScalar(radii.sun * 5);
      corona.quaternion.copy(camera.quaternion);
      sunMarker.position.copy(sun.position).addScaledVector(cameraDirection, .003);
      earthMarker.position.copy(earth.position).addScaledVector(cameraDirection, .003);
      sunMarker.quaternion.copy(camera.quaternion);
      earthMarker.quaternion.copy(camera.quaternion);

      renderer.render(scene, camera);
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(repaint);
      controls.dispose();
      resize.disconnect();
      map.dispose();
      sphere.dispose();
      markerGeometry.dispose();
      scene.traverse(object => object.material?.dispose());
      geometry.dispose();
      traceGeometry.dispose();
      corona.geometry.dispose();
      renderer.dispose();
    },
  };
}
