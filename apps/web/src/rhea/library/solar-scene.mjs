import {
  AdditiveBlending, AmbientLight, BufferGeometry, DirectionalLight, Float32BufferAttribute,
  Group, Line, LineBasicMaterial, Mesh, MeshBasicMaterial, MeshLambertMaterial, OrthographicCamera, PlaneGeometry,
  RingGeometry, Scene, ShaderMaterial, SphereGeometry, SRGBColorSpace, TextureLoader, Vector3, WebGLRenderer,
} from 'three';
import { aspect, earthMap, orbitPoint, orbitSegments, proportions, sunX, tilt, trueRadii, turn } from './solar-progress.mjs';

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
    void main() {
      vec3 n = normalize(surface);
      float granules = .34 * grain(n * 7.0) + .33 * grain(n * 25.0) + .33 * grain(n * 71.0);
      float limb = smoothstep(0.0, 1.0, normalize(facing).z);
      vec3 ochre = vec3(.57, .115, .025);
      vec3 gold = vec3(1.0, .79, .39);
      gl_FragColor = vec4(mix(ochre, gold, .34 * limb + .66 * granules), 1.0);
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

  const sphere = new SphereGeometry(1, 64, 40);
  const sun = new Mesh(sphere, sunMaterial());
  sun.position.x = sunX;
  const corona = new Mesh(new PlaneGeometry(1, 1), coronaMaterial());
  corona.position.copy(sun.position);
  corona.position.z = -.17;
  corona.scale.setScalar(proportions.sun * 5);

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
  const geometry = new BufferGeometry().setFromPoints(
    Array.from({ length: orbitSegments + 1 }, (_, index) => new Vector3(...orbitPoint(index / orbitSegments))),
  );
  const traceGeometry = new BufferGeometry();
  const tracePoints = geometry.attributes.position.array.slice();
  traceGeometry.setAttribute('position', new Float32BufferAttribute(tracePoints, 3));
  const orbit = new Line(geometry, new LineBasicMaterial({ color: '#a3bdd6', transparent: true, opacity: .49 }));
  const trace = new Line(traceGeometry, new LineBasicMaterial({ color: '#83dbff' }));
  trace.position.z = .0001;

  const markerGeometry = new RingGeometry(.0105, .012, 36);
  const sunMarker = new Mesh(markerGeometry, new MeshBasicMaterial({ color: '#ffd39a' }));
  const earthMarker = new Mesh(markerGeometry, new MeshBasicMaterial({ color: '#bdeeff' }));
  sunMarker.position.set(sunX, 0, .003);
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
  const resize = new ResizeObserver(invalidate);
  resize.observe(canvas);

  return {
    draw({ fraction, rotation, trueScale }) {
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

      earth.position.set(...orbitPoint(fraction));
      earthMarker.position.copy(earth.position);
      earthMarker.position.z += .003;
      const radii = trueScale ? trueRadii : proportions;
      sun.scale.setScalar(radii.sun);
      earth.scale.setScalar(radii.earth);
      surface.rotation.y = -Math.PI / 2 + rotation * turn;
      light.position.copy(sun.position).sub(earth.position);
      atmosphere.material.uniforms.towardSun.value.copy(light.position).normalize();
      corona.visible = atmosphere.visible = !trueScale;
      sunMarker.visible = earthMarker.visible = trueScale;

      if (lastFraction !== fraction) {
        // Replace the last vertex with the exact verified position between samples.
        // Restore it from the orbit before changing the range for the next update.
        const index = Math.ceil(fraction * orbitSegments);
        const vertices = traceGeometry.attributes.position;
        if (lastIndex !== undefined) vertices.copyAt(lastIndex, geometry.attributes.position, lastIndex);
        vertices.setXYZ(index, earth.position.x, earth.position.y, earth.position.z);
        vertices.needsUpdate = true;
        traceGeometry.setDrawRange(0, index + 1);
        lastIndex = index;
        lastFraction = fraction;
      }
      renderer.render(scene, camera);
    },
    dispose() {
      disposed = true;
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
