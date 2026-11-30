// GLSL for the Sun–Earth progress scene, kept as plain strings so the shaders can be compiled outside three.js.
// `time` is the animation clock in seconds; `towardSun` is the unit direction to the Sun in view space.
// The camera is orthographic, so the view direction is always +z in view space.

export const noise = `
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
  }`;

export const objectNormalVertex = `
  varying vec3 surface;
  varying vec3 facing;
  void main() {
    surface = normal;
    facing = normalMatrix * normal;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;

export const sunFragment = `
  uniform float time;
  varying vec3 surface;
  varying vec3 facing;
  ${noise}
  float spot(vec3 n, vec3 center, float radius, float grainValue) {
    float distanceToCenter = distance(n, normalize(center));
    float edge = radius + .02 * (grainValue - .5);
    float penumbra = 1.0 - smoothstep(edge * .52, edge, distanceToCenter);
    float umbra = 1.0 - smoothstep(edge * .23, edge * .55, distanceToCenter);
    return .38 * penumbra + .58 * umbra;
  }
  void main() {
    vec3 n = normalize(surface);
    // Convection cells drift and boil at different speeds, so the surface keeps moving between rotations.
    float granules = .34 * grain(n * 7.0 + vec3(0.0, time * .035, 0.0))
                   + .33 * grain(n * 25.0 + vec3(time * .09, 0.0, 0.0))
                   + .33 * grain(n * 71.0 + vec3(0.0, 0.0, time * .35));
    float facingZ = normalize(facing).z;
    float limb = smoothstep(0.0, 1.0, facingZ);
    vec3 ochre = vec3(.57, .115, .025);
    vec3 gold = vec3(1.0, .79, .39);
    vec3 photosphere = mix(ochre, gold, .34 * limb + .66 * granules);
    // Faculae: bright veins that brighten toward the limb and shimmer slowly.
    float veins = smoothstep(.62, .86, grain(n * 13.0 + vec3(time * .05))) * (1.0 - limb) * .35;
    photosphere += vec3(.55, .32, .08) * veins;
    float spots = spot(n, vec3(-.26, .29, .94), .12, granules)
                + spot(n, vec3(-.40, .31, .85), .061, granules)
                + spot(n, vec3(.48, -.25, -.85), .105, granules)
                + spot(n, vec3(.97, .21, .06), .085, granules)
                + spot(n, vec3(-.86, -.32, -.42), .10, granules);
    vec3 color = mix(photosphere, vec3(.045, .009, .003), min(spots, 1.0));
    // A faint breathing of the whole disc.
    color *= .965 + .035 * sin(time * 1.3);
    gl_FragColor = vec4(color, 1.0);
    #include <colorspace_fragment>
  }`;

export const planeVertex = `
  varying vec2 point;
  void main() {
    point = uv * 2.0 - 1.0;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;

export const coronaFragment = `
  uniform float time;
  varying vec2 point;
  void main() {
    float radius = length(point);
    float angle = atan(point.y, point.x);
    float rays = .72 + .17 * sin(angle * 9.0 + radius * 10.0 - time * .55)
                     + .1 * sin(angle * 17.0 - radius * 18.0 + time * .8)
                     + .06 * sin(angle * 5.0 + time * .3);
    float pulse = .94 + .06 * sin(time * 1.1) + .03 * sin(time * 2.9);
    float glow = exp(-7.3 * max(radius - .39, 0.0)) * (1.0 - smoothstep(.69, 1.0, radius));
    gl_FragColor = vec4(1.0, .30 + .05 * pulse, .075, glow * rays * .49 * pulse);
    #include <colorspace_fragment>
  }`;

export const earthVertex = `
  varying vec2 mapUv;
  varying vec3 facing;
  void main() {
    mapUv = uv;
    facing = normalMatrix * normal;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;

// Day side with a soft terminator and warm twilight, ocean glint, and a thin atmospheric veil. The night side
// keeps the continents faintly readable instead of going flat black.
export const earthFragment = `
  uniform sampler2D map;
  uniform vec3 towardSun;
  varying vec2 mapUv;
  varying vec3 facing;
  void main() {
    vec3 n = normalize(facing);
    vec3 l = normalize(towardSun);
    vec3 albedo = texture2D(map, mapUv).rgb;
    float ocean = smoothstep(.4, .58, albedo.b / (albedo.r + albedo.g + albedo.b + .0005));
    // The source map is dark over open water: lift it toward the blue of Rayleigh-scattered sky.
    albedo = mix(albedo, vec3(.02, .09, .26), ocean * .55);
    float ndl = dot(n, l);
    float day = smoothstep(-.1, .32, ndl);
    float twilight = exp(-pow(ndl / .07, 2.0));
    vec3 sunlight = vec3(1.0, .96, .9);
    vec3 lit = albedo * sunlight * (.1 + 1.6 * day) + vec3(.012, .05, .13) * ocean * day;
    vec3 night = albedo * vec3(.018, .034, .075) * (1.0 - day);
    // Glint of the Sun on open water, kept off the land and the night side.
    vec3 mid = normalize(l + vec3(0.0, 0.0, 1.0));
    float glint = pow(max(dot(n, mid), 0.0), 110.0) * ocean * day;
    float sheen = pow(max(dot(n, mid), 0.0), 9.0) * ocean * day * .09;
    float limb = pow(1.0 - max(n.z, 0.0), 2.6);
    vec3 veil = mix(vec3(.2, .5, 1.0), vec3(1.0, .52, .24), twilight) * limb * (.12 + .5 * smoothstep(-.3, .7, ndl));
    vec3 color = lit + night + vec3(1.0, .95, .82) * (glint * .6 + sheen) + veil
      + vec3(1.0, .42, .14) * twilight * .035 * (1.0 - ocean * .5);
    gl_FragColor = vec4(color, 1.0);
    #include <colorspace_fragment>
  }`;

export const cloudFragment = `
  uniform vec3 towardSun;
  uniform float time;
  varying vec3 surface;
  varying vec3 facing;
  ${noise}
  void main() {
    vec3 p = normalize(surface);
    float shape = .42 * grain(p * 4.5 + vec3(0.0, time * .004, 0.0))
                + .28 * grain(p * 10.0 + 3.1) + .18 * grain(p * 22.0 + 7.3) + .12 * grain(p * 46.0 + 1.7);
    float cover = smoothstep(.5, .74, shape);
    vec3 n = normalize(facing);
    float ndl = dot(n, normalize(towardSun));
    float day = smoothstep(-.12, .35, ndl);
    float twilight = exp(-pow(ndl / .15, 2.0));
    vec3 color = mix(vec3(.025, .04, .08), vec3(1.0, .98, .95), day);
    color = mix(color, vec3(1.0, .6, .38), twilight * .45);
    gl_FragColor = vec4(color, cover * .42);
    #include <colorspace_fragment>
  }`;

export const airFragment = `
  uniform vec3 towardSun;
  varying vec3 surface;
  varying vec3 facing;
  void main() {
    vec3 n = normalize(facing);
    float ndl = dot(towardSun, n);
    float rim = pow(1.0 - max(n.z, 0.0), 3.0);
    float sunlight = smoothstep(-.24, .62, ndl);
    float twilight = exp(-pow(ndl / .2, 2.0));
    vec3 blue = vec3(.12, .47, 1.0);
    vec3 color = mix(blue, vec3(1.0, .5, .2), twilight * .65);
    gl_FragColor = vec4(color, rim * (.2 + .65 * sunlight + .25 * twilight));
    #include <colorspace_fragment>
  }`;

export const haloFragment = `
  uniform float time;
  varying vec2 point;
  void main() {
    float radius = length(point);
    float phase = fract(time * .42);
    float ring = exp(-pow((radius - (.42 + .5 * phase)) / .055, 2.0)) * (1.0 - phase);
    float soft = exp(-9.0 * max(radius - .3, 0.0)) * (1.0 - smoothstep(.55, 1.0, radius)) * .22;
    gl_FragColor = vec4(.5, .86, 1.0, (ring * .55 + soft) * (1.0 - smoothstep(.85, 1.0, radius)));
    #include <colorspace_fragment>
  }`;
