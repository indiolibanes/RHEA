import {
  AdditiveBlending, BufferGeometry, DataTexture, DirectionalLight, Float32BufferAttribute,
  Group, Line, LineBasicMaterial, Mesh, MeshBasicMaterial, OrthographicCamera, PlaneGeometry,
  RingGeometry, Scene, ShaderMaterial, SphereGeometry, SRGBColorSpace, TextureLoader, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  airFragment, cloudFragment, coronaFragment, earthFragment, earthVertex, haloFragment, objectNormalVertex, planeVertex, sunFragment,
} from './solar-shaders.mjs';
import { aspect, earthMap, orbitPoint, orbitSegments, proportions, solarFocus, spinSeconds, tilt, trueRadii, turn } from './solar-progress.mjs';

const clock = () => ({ time: { value: 0 } });
const sunMaterial = () => new ShaderMaterial({ uniforms: clock(), vertexShader: objectNormalVertex, fragmentShader: sunFragment });

const coronaMaterial = () => new ShaderMaterial({
  uniforms: clock(), transparent: true, depthWrite: false, blending: AdditiveBlending,
  vertexShader: planeVertex, fragmentShader: coronaFragment,
});

const haloMaterial = () => new ShaderMaterial({
  uniforms: clock(), transparent: true, depthWrite: false, blending: AdditiveBlending,
  vertexShader: planeVertex, fragmentShader: haloFragment,
});

// The Sun's direction in view space is one shared uniform for the surface, the clouds and the air.
const earthMaterials = (towardSun, map) => ({
  surface: new ShaderMaterial({ uniforms: { map: { value: map }, towardSun }, vertexShader: earthVertex, fragmentShader: earthFragment }),
  clouds: new ShaderMaterial({ uniforms: { towardSun, ...clock() }, transparent: true, depthWrite: false,
    vertexShader: objectNormalVertex, fragmentShader: cloudFragment }),
  air: new ShaderMaterial({ uniforms: { towardSun }, transparent: true, depthWrite: false, blending: AdditiveBlending,
    vertexShader: objectNormalVertex, fragmentShader: airFragment }),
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
  // Until the map arrives, a flat ocean blue keeps the globe from flashing black.
  const placeholder = new DataTexture(new Uint8Array([52, 141, 204, 255]), 1, 1);
  placeholder.colorSpace = SRGBColorSpace;
  placeholder.needsUpdate = true;
  const towardSun = { value: new Vector3(1, 0, 0) };
  const materials = earthMaterials(towardSun, placeholder);
  const surface = new Mesh(sphere, materials.surface);
  surface.rotation.y = -Math.PI / 2;
  const clouds = new Mesh(sphere, materials.clouds);
  clouds.scale.setScalar(1.014);
  axis.add(surface, clouds);
  const atmosphere = new Mesh(sphere, materials.air);
  atmosphere.scale.setScalar(1.06);
  earth.add(axis, atmosphere);
  const halo = new Mesh(new PlaneGeometry(1, 1), haloMaterial());

  const light = new DirectionalLight('#fff1df', 2.6);
  const coordinates = new Float32Array((orbitSegments + 1) * 3);
  const geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(coordinates, 3));
  const traceGeometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(coordinates, 3));
  const orbit = new Line(geometry, new LineBasicMaterial({ color: '#a3bdd6', transparent: true, opacity: .49 }));
  const trace = new Line(traceGeometry, new LineBasicMaterial({ color: '#83dbff' }));
  trace.position.z = .0001;

  const markerGeometry = new RingGeometry(.0105, .012, 36);
  const sunMarker = new Mesh(markerGeometry, new MeshBasicMaterial({ color: '#ffd39a' }));
  const earthMarker = new Mesh(markerGeometry, new MeshBasicMaterial({ color: '#bdeeff' }));
  scene.add(sun, corona, earth, halo, light, light.target, orbit, trace, sunMarker, earthMarker);

  let disposed = false;
  const map = new TextureLoader().load(earthMap, texture => {
    if (disposed) return;
    texture.colorSpace = SRGBColorSpace;
    surface.material.uniforms.map.value = texture;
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
      const rotation = ((spin % spinSeconds.earth) / spinSeconds.earth) * turn;
      surface.rotation.y = -Math.PI / 2 + rotation;
      // Weather drifts a little faster than the ground beneath it.
      clouds.rotation.y = -Math.PI / 2 + rotation * 1.07 + .6;
      sun.material.uniforms.time.value = corona.material.uniforms.time.value = halo.material.uniforms.time.value =
        clouds.material.uniforms.time.value = spin;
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
      halo.visible = system && !trueScale && earth.visible;

      towardSun.value.copy(light.position).transformDirection(camera.matrixWorldInverse);
      camera.getWorldDirection(cameraDirection).negate();
      corona.position.copy(sun.position).addScaledVector(cameraDirection, -radii.sun * 1.1);
      corona.scale.setScalar(radii.sun * 5);
      corona.quaternion.copy(camera.quaternion);
      halo.position.copy(earth.position).addScaledVector(cameraDirection, radii.earth * 1.2);
      halo.scale.setScalar(radii.earth * 7);
      halo.quaternion.copy(camera.quaternion);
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
      placeholder.dispose();
      halo.geometry.dispose();
      scene.traverse(object => object.material?.dispose());
      geometry.dispose();
      traceGeometry.dispose();
      corona.geometry.dispose();
      renderer.dispose();
    },
  };
}
