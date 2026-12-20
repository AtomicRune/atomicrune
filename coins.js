/* Glass tokens: procedural lathe geometry, in-shader refraction (6 bounces inside an analytic solid),
   procedural studio light rendered once, ink mode for light pages, bloom + composite, hover flick,
   click pulse, parallax. Vanilla three.js (global THREE, r158). Usage:
     const coins = createCoins(hostEl, { ...props }, eventTargetEl);
     coins.set({ count: 9 }); coins.pulse(.5,.5); coins.destroy(); */
(function () {
  const TAU = Math.PI * 2, RAD = Math.PI / 180, CAM_Z = 1 / Math.tan(30 * RAD / 2);

  const VERT = `
in vec3 aTrue; in vec3 aSmooth; in vec3 aOffset; in vec4 aQuat; in float aScale;
uniform mat4 uViewProjection; uniform vec3 uCamera;
out vec3 vLocal; out vec3 vTrue; out vec3 vSmooth; flat out vec3 vEye; flat out mat3 vToEnv;
vec3 turn(vec4 q, vec3 v) { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
void main() {
  float size = max(aScale, 1e-4);
  vec3 world = aOffset + turn(aQuat, position * size);
  vLocal = position; vTrue = aTrue; vSmooth = aSmooth;
  vEye = turn(vec4(-aQuat.xyz, aQuat.w), uCamera - aOffset) / size;
  vToEnv = mat3(turn(aQuat, vec3(1.0, 0.0, 0.0)), turn(aQuat, vec3(0.0, 1.0, 0.0)), turn(aQuat, vec3(0.0, 0.0, 1.0)));
  gl_Position = uViewProjection * vec4(world, 1.0);
}`;

  const FRAG = `
precision highp float; precision highp int;
uniform sampler2D uEnv; uniform sampler2D uSoft; uniform float uEnvSize; uniform float uSoftSize;
uniform float uFrost; uniform vec3 uShape; uniform float uIor; uniform float uSpread; uniform vec3 uSigma;
uniform vec3 uBackdrop; uniform vec3 uAmbient; uniform float uPeak; uniform float uDome; uniform vec2 uRecess; uniform vec2 uReeds;
in vec3 vLocal; in vec3 vTrue; in vec3 vSmooth; flat in vec3 vEye; flat in mat3 vToEnv;
out vec4 fragColor;
const float RADIUS = 0.5; const float FAR = 1e9;
vec2 spot(vec3 d) { vec3 n = vToEnv * d; n.z = -n.z; n /= abs(n.x) + abs(n.y) + abs(n.z);
  vec2 e = n.z >= 0.0 ? n.xy : (1.0 - abs(n.yx)) * vec2(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0); return e * 0.5 + 0.5; }
vec3 crisp(vec3 d) { return textureLod(uEnv, spot(d) * ((uEnvSize - 1.0) / uEnvSize) + 0.5 / uEnvSize, 0.0).rgb; }
vec3 hazy(vec3 d) { return textureLod(uSoft, spot(d) * ((uSoftSize - 1.0) / uSoftSize) + 0.5 / uSoftSize, 0.0).rgb; }
float leave(float a, float b, float c) { float root = sqrt(max(b * b - a * c, 0.0));
  if (b < 0.0) return a > 1e-7 ? (root - b) / a : FAR; float q = -(b + root); return q < -1e-9 ? max(c / q, 0.0) : FAR; }
float fresnelIn(float cosi, float n) { float cost = sqrt(1.0 - (1.0 - cosi * cosi) / (n * n));
  float rs = (cosi - n * cost) / (cosi + n * cost); float rp = (n * cosi - cost) / (n * cosi + cost); return 0.5 * (rs * rs + rp * rp); }
float fresnelOut(float cosi, float n) { float s2 = n * n * (1.0 - cosi * cosi); if (s2 >= 1.0) return 1.0; float cost = sqrt(1.0 - s2);
  float rs = (n * cosi - cost) / (n * cosi + cost); float rp = (cosi - n * cost) / (cosi + n * cost); return 0.5 * (rs * rs + rp * rp); }
void main() {
  float h = uShape.x; float slope = uShape.y / uShape.z; float K = RADIUS - uShape.y + slope * h;
  vec3 D = normalize(vLocal - vEye); vec3 N = normalize(vTrue);
  vec3 S = normalize(vSmooth + vec3(vLocal.x, 0.0, vLocal.z) * (2.0 * uDome * step(0.999, abs(N.y))));
  if (uReeds.x > 0.0 && abs(N.y) < 0.01 && dot(vLocal.xz, vLocal.xz) > 0.24) {
    float phi = atan(vLocal.z, vLocal.x) * uReeds.x; vec3 along = normalize(vec3(-vLocal.z, 0.0, vLocal.x));
    float ridge = cos(phi) * (0.55 + 0.45 * cos(phi * 2.0));
    N = normalize(N + along * (ridge * uReeds.y)); S = normalize(S + along * (ridge * uReeds.y * 1.4)); }
  float haze = abs(N.y) < 0.3 ? uFrost : 0.0;
  float gloss = fresnelIn(clamp(-dot(D, S), 0.0, 1.0), uIor);
  vec3 mirror = reflect(D, S); vec3 light = crisp(mirror);
  if (haze > 0.0) light = mix(light, hazy(mirror), haze);
  light *= gloss; vec3 weight = vec3(gloss);
  float cosN = clamp(-dot(D, N), 0.001, 1.0);
  vec3 d = refract(D, N, 1.0 / uIor); vec3 o = vLocal - N * 2e-4;
  vec3 power = vec3(1.0 - fresnelIn(cosN, uIor)); vec3 through = vec3(0.0);
  for (int k = 0; k < 6; k++) {
    float ty = d.y > 1e-6 ? (h - o.y) / d.y : (d.y < -1e-6 ? (-h - o.y) / d.y : FAR);
    float a = dot(d.xz, d.xz); float b = dot(o.xz, d.xz); float r2 = dot(o.xz, o.xz);
    float tc = leave(a, b, r2 - RADIUS * RADIUS);
    float wt = K - slope * o.y; float wb = K + slope * o.y; float ac = a - slope * slope * d.y * d.y;
    float tt = leave(ac, b + slope * d.y * wt, r2 - wt * wt); float tb = leave(ac, b - slope * d.y * wb, r2 - wb * wb);
    float tf = FAR; float tw = FAR;
    if (uRecess.y > 0.0) {
      float fy = h - uRecess.y;
      float tp = d.y > 1e-6 ? (fy - o.y) / d.y : (d.y < -1e-6 ? (-fy - o.y) / d.y : FAR);
      if (tp > 0.0 && tp < FAR) { vec2 pq = o.xz + d.xz * tp; if (dot(pq, pq) < uRecess.x * uRecess.x) tf = tp; }
      float cw = r2 - uRecess.x * uRecess.x; float disc = b * b - a * cw;
      if (cw > 0.0 && b < 0.0 && a > 1e-7 && disc > 0.0) { float tq = (-b - sqrt(disc)) / a; if (tq > 0.0 && abs(o.y + d.y * tq) > fy) tw = tq; } }
    float t = min(min(min(ty, tc), min(tt, tb)), min(tf, tw));
    vec3 q = o + d * t; vec3 n;
    if (t == tf || t == ty) { n = vec3(0.0, d.y > 0.0 ? 1.0 : -1.0, 0.0); }
    else if (t == tw) { vec2 inward = -normalize(q.xz); n = vec3(inward.x, 0.0, inward.y); }
    else { vec2 radial = normalize(q.xz); if (t == tc) n = vec3(radial.x, 0.0, radial.y); else n = normalize(vec3(radial.x, t == tt ? slope : -slope, radial.y)); }
    power *= exp(-uSigma * t);
    float F = fresnelOut(clamp(dot(d, n), 0.0, 1.0), uIor);
    if (F < 1.0) {
      vec3 share = power * (1.0 - F); vec3 mid = refract(d, -n, uIor); vec3 seen;
      if (uSpread > 0.0) { float fan = uSpread * smoothstep(0.0, 0.5, dot(mid, n));
        vec3 warm = refract(d, -n, uIor - fan); vec3 cold = refract(d, -n, uIor + fan); if (dot(cold, cold) < 0.5) cold = mid;
        seen = vec3(crisp(warm).r, crisp(mid).g, crisp(cold).b); } else { seen = crisp(mid); }
      if (haze > 0.0) seen = mix(seen, hazy(mid), haze);
      light += share * seen; through += share; }
    power *= F;
    if (max(power.r, max(power.g, power.b)) < 0.012) { power = vec3(0.0); break; }
    o = q - n * 2e-4; d = reflect(d, n); }
  light += power * uAmbient; weight += through + power;
  float clear = min(through.r, min(through.g, through.b));
  vec3 color = light + (weight - clear) * uBackdrop;
  float level = max(color.r, max(color.g, color.b));
  if (level > 0.0) color *= uPeak * (1.0 - exp(-level / uPeak)) / level;
  fragColor = vec4(color, 1.0 - clear);
}`;

  const QUAD = `out vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

  const ENV = `
precision highp float;
uniform float uSize; uniform vec3 uLight; uniform vec3 uGlass; uniform float uAngle; uniform float uInk; uniform vec3 uPage;
out vec4 fragColor;
const float TAU = 6.283185307179586; const float RAD = 0.017453292519943295;
float hash(float n) { return fract(sin(n * 12.9898 + 4.1414) * 43758.5453); }
vec3 decode(vec2 e) { vec3 n = vec3(e, 1.0 - abs(e.x) - abs(e.y)); float t = max(-n.z, 0.0);
  n.x += n.x >= 0.0 ? -t : t; n.y += n.y >= 0.0 ? -t : t; n.z = -n.z; return normalize(n); }
float box(vec3 d, float az, float pol, vec2 reach, vec2 soft, out vec2 at) { az *= RAD; pol *= RAD; at = vec2(0.0);
  vec3 c = vec3(sin(pol) * cos(az), sin(pol) * sin(az), cos(pol)); float k = dot(d, c); if (k <= 0.05) return 0.0;
  vec3 u = vec3(-sin(az), cos(az), 0.0); vec3 v = cross(c, u); vec2 p = vec2(dot(d, u), dot(d, v)) / k; at = p / reach;
  vec2 e = 1.0 - smoothstep(reach - soft, reach + soft, abs(p)); return e.x * e.y; }
vec2 band(float a, float p, vec2 span, float count, float seed, vec2 fill) {
  float mid = 0.5 * (span.x + span.y) * RAD; float tall = 0.5 * (span.y - span.x) * RAD;
  float inside = 1.0 - smoothstep(tall - 0.008, tall + 0.008, abs(p - mid));
  float x = (a / TAU + 0.5 + seed) * count; float id = mod(floor(x), count);
  float wide = mix(fill.x, fill.y, hash(id + seed * 17.0)); float edge = 0.008 * count / (TAU * max(sin(p), 0.3));
  float segment = 1.0 - smoothstep(wide - edge, wide + edge, abs(fract(x) - 0.5));
  return vec2(inside * segment, hash(id * 3.1 + seed * 29.0)); }
float panes(float x, float count, float seed) { float t = (clamp(x, -1.0, 1.0) * 0.5 + 0.5) * count;
  float id = min(floor(t), count - 1.0); float f = abs(t - id - 0.5);
  return (1.0 - 0.8 * smoothstep(0.46, 0.49, f)) * mix(0.6, 1.0, hash(id + seed)); }
void main() {
  vec2 e = (gl_FragCoord.xy - 0.5) / (uSize - 1.0) * 2.0 - 1.0; vec3 d = decode(e);
  float ca = cos(uAngle); float sa = sin(uAngle); d = vec3(ca * d.x + sa * d.y, ca * d.y - sa * d.x, d.z);
  float p = acos(clamp(d.z, -1.0, 1.0)); float a = atan(d.y, d.x);
  vec3 hot = mix(uLight, vec3(1.0), 0.25); vec3 lilac = mix(uLight, uGlass, 0.25); vec3 cool = mix(uGlass, uLight, 0.25);
  float lean = dot(d.xy, vec2(-0.866, 0.5)); vec2 g = d.xy / (1.0 + max(d.z, -0.6));
  vec2 r = vec2(g.x * 0.8 + g.y * 0.6, g.y * 0.8 - g.x * 0.6);
  float blob = 0.5 + 0.5 * sin(r.x * 11.0 + 0.9) * sin(r.y * 9.0 - 0.4); float shift = 0.5 + 0.5 * sin(r.x * 5.0 - r.y * 6.0 + 2.2);
  float w = clamp(0.5 + 1.1 * lean + 0.25 * (shift - 0.5), 0.0, 1.0);
  vec3 ramp = mix(mix(cool, lilac, smoothstep(0.0, 0.35, w)), mix(uLight, hot, smoothstep(0.6, 1.0, w)), smoothstep(0.3, 0.65, w));
  float front = 1.0 - smoothstep(92.0 * RAD, 100.0 * RAD, p); float pane = r.x * 2.2 + 0.3;
  float sheet = mix(0.72, 1.0, mix(hash(floor(pane)), hash(floor(pane) + 1.0), smoothstep(0.3, 0.7, fract(pane))));
  vec3 light = ramp * (mix(4.0, 42.0, pow(w, 1.2)) * mix(0.55, 1.0, smoothstep(0.2, 0.8, blob)) * sheet * front);
  vec2 at; float k = box(d, -40.0, 98.0, vec2(0.6, 0.3), vec2(0.012), at);
  light += cool * (9.0 * k * mix(0.4, 1.0, smoothstep(-1.0, 0.8, at.x)) * panes(at.x, 2.0, 5.3));
  float warm = 0.5 + 0.5 * cos(a - 155.0 * RAD); vec3 tone = mix(lilac, uLight, smoothstep(0.05, 0.6, warm));
  float belt = smoothstep(116.0 * RAD, 119.0 * RAD, p) * (1.0 - smoothstep(158.0 * RAD, 160.5 * RAD, p));
  float rise = smoothstep(116.0 * RAD, 158.0 * RAD, p); float level = mix(0.6, 2.0, rise) * mix(0.7, 1.0, warm);
  vec2 b = band(a, p, vec2(124.0, 150.0), 5.0, 0.13, vec2(0.12, 0.3)); level *= 1.0 + 0.9 * b.x * step(0.35, b.y);
  b = band(a, p, vec2(114.0, 162.0), 4.0, 0.57, vec2(0.455, 0.475)); level *= mix(0.12, 1.0, b.x);
  level *= mix(0.2, 1.0, smoothstep(0.0, 0.012, abs(p - 138.0 * RAD) - 0.01));
  light += tone * (level * belt);
  k = box(d, 60.0, 140.0, vec2(0.3, 0.16), vec2(0.012), at); light += hot * (6.0 * k);
  light += mix(cool, vec3(1.0), 0.3) * 10.0 * box(d, 20.0, 78.0, vec2(0.04, 0.4), vec2(0.008), at);
  light += hot * 14.0 * box(d, 52.0, 74.0, vec2(0.3, 0.035), vec2(0.008), at);
  light += hot * 12.0 * box(d, -120.0, 84.0, vec2(0.035, 0.3), vec2(0.008), at);
  float behind = smoothstep(120.0 * RAD, 175.0 * RAD, p); light += mix(uGlass, uLight, 0.35) * (0.015 + 0.06 * behind);
  if (uInk > 0.5) {
    float luma = dot(light, vec3(0.2126, 0.7152, 0.0722)); float cross = dot(uLight, uGlass);
    float warmth = max(dot(light, uLight) * dot(uGlass, uGlass) - dot(light, uGlass) * cross, 0.0);
    float chill = max(dot(light, uGlass) * dot(uLight, uLight) - dot(light, uLight) * cross, 0.0);
    vec3 ink = mix(uGlass * 0.7, uLight * mix(vec3(1.0), uLight, 0.7) * 0.9, warmth / max(warmth + chill, 1e-6));
    light = -(1.0 - exp(-luma * 0.24)) * max(uPage - ink, 0.0); }
  fragColor = vec4(light, 1.0);
}`;

  const SOFT = `
precision highp float;
uniform sampler2D uSource; uniform float uSourceSize; uniform float uSize; uniform float uSpread;
out vec4 fragColor;
vec3 decode(vec2 e) { vec3 n = vec3(e, 1.0 - abs(e.x) - abs(e.y)); float t = max(-n.z, 0.0);
  n.x += n.x >= 0.0 ? -t : t; n.y += n.y >= 0.0 ? -t : t; n.z = -n.z; return normalize(n); }
vec2 encode(vec3 d) { vec3 n = vec3(d.xy, -d.z); n /= abs(n.x) + abs(n.y) + abs(n.z);
  vec2 e = n.z >= 0.0 ? n.xy : (1.0 - abs(n.yx)) * vec2(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0);
  return (e * 0.5 + 0.5) * ((uSourceSize - 1.0) / uSourceSize) + 0.5 / uSourceSize; }
void main() {
  vec2 e = (gl_FragCoord.xy - 0.5) / (uSize - 1.0) * 2.0 - 1.0; vec3 n = decode(e);
  vec3 u = normalize(cross(n, abs(n.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0))); vec3 v = cross(n, u);
  vec3 sum = vec3(0.0); float total = 0.0;
  for (int i = 0; i < 144; i++) { float f = (float(i) + 0.5) / 144.0; float turn = float(i) * 2.39996323;
    vec3 d = normalize(n + (u * cos(turn) + v * sin(turn)) * (sqrt(f) * uSpread)); float weight = 1.0 - 0.75 * f;
    sum += textureLod(uSource, encode(d), 3.0).rgb * weight; total += weight; }
  fragColor = vec4(sum / total, 1.0);
}`;

  const DOWN = `
precision highp float;
uniform sampler2D uSource; uniform vec2 uTexel; uniform float uFirst; uniform float uInk; uniform float uThreshold; uniform float uPeak; uniform vec3 uBackdrop;
in vec2 vUv; out vec4 fragColor;
void main() {
  vec4 a = texture(uSource, vUv + uTexel * vec2(-1.0, -1.0)); vec4 b = texture(uSource, vUv + uTexel * vec2(1.0, -1.0));
  vec4 c = texture(uSource, vUv + uTexel * vec2(-1.0, 1.0)); vec4 d = texture(uSource, vUv + uTexel * vec2(1.0, 1.0));
  vec4 color = (a + b + c + d) * 0.125 + texture(uSource, vUv) * 0.5;
  if (uFirst > 0.5) { vec3 x = color.rgb - color.a * uBackdrop;
    if (uInk > 0.5) { color.rgb = min(x, 0.0); }
    else { x = max(x, 0.0); float level = max(x.r, max(x.g, x.b));
      float peak = -uPeak * log(1.0 - min(level / uPeak, 0.985)); float knee = uThreshold * 0.6 + 1e-4;
      float soft = clamp(peak - uThreshold + knee, 0.0, 2.0 * knee);
      float keep = max(soft * soft / (4.0 * knee), peak - uThreshold) / max(level, 1e-4); color.rgb = x * keep; } }
  fragColor = color;
}`;

  const UP = `
precision highp float;
uniform sampler2D uSource; uniform sampler2D uBase; uniform vec2 uTexel; uniform float uKeep;
in vec2 vUv; out vec4 fragColor;
void main() {
  vec4 sum = texture(uSource, vUv) * 4.0;
  sum += texture(uSource, vUv + uTexel * vec2(-1.0, 0.0)) * 2.0; sum += texture(uSource, vUv + uTexel * vec2(1.0, 0.0)) * 2.0;
  sum += texture(uSource, vUv + uTexel * vec2(0.0, -1.0)) * 2.0; sum += texture(uSource, vUv + uTexel * vec2(0.0, 1.0)) * 2.0;
  sum += texture(uSource, vUv + uTexel * vec2(-1.0, -1.0)); sum += texture(uSource, vUv + uTexel * vec2(1.0, -1.0));
  sum += texture(uSource, vUv + uTexel * vec2(-1.0, 1.0)); sum += texture(uSource, vUv + uTexel * vec2(1.0, 1.0));
  fragColor = texture(uBase, vUv) + sum * (uKeep / 16.0);
}`;

  const COMP = `
precision highp float;
uniform sampler2D uScene; uniform sampler2D uBloom; uniform vec3 uBackdrop; uniform vec3 uTint; uniform float uGlow; uniform float uExposure; uniform float uInk; uniform float uSeed;
in vec2 vUv; out vec4 fragColor;
float hash(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec3 encode(vec3 c) { c = clamp(c, 0.0, 1.0); return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c)); }
void main() {
  vec4 scene = texture(uScene, vUv); vec3 bloom = texture(uBloom, vUv).rgb; float cover = clamp(scene.a, 0.0, 1.0); vec3 color;
  if (uInk < 0.5) { vec3 base = uBackdrop * (1.0 - cover); vec3 lit = max(scene.rgb + bloom * uTint * uGlow, 0.0) * uExposure;
    vec3 seen = 1.0 - exp(-lit); float peak = max(seen.r, max(seen.g, seen.b));
    seen = mix(seen, vec3(peak), smoothstep(0.8, 1.0, peak) * 0.6); color = base + (1.0 - base) * seen; }
  else { color = uBackdrop * (1.0 - cover) + scene.rgb + bloom * uGlow * 0.5; }
  float grain = hash(gl_FragCoord.xy + uSeed * 311.0) - 0.5;
  fragColor = vec4(encode(color) + grain / 255.0, 1.0);
}`;

  const clamp = (a, b, c) => Math.min(c, Math.max(b, a));
  const num = (a, b) => Number.isFinite(a) ? a : b;
  const wrap = (a, b) => (a % b + b) % b;
  const fract = a => a - Math.floor(a);
  const smooth = a => { const b = clamp(a, 0, 1); return b * b * (3 - 2 * b); };
  const rnd = a => fract(43758.5453 * Math.sin(127.1 * a + 311.7));
  const slopeAt = a => { const b = clamp(.676 + .146 * a, .259, .866); return b / Math.sqrt(1 - b * b); };
  const toLin = a => a <= .04045 ? a / 12.92 : Math.pow((a + .055) / 1.055, 2.4);
  const mix3 = (a, b, c) => [a[0] + (b[0] - a[0]) * c, a[1] + (b[1] - a[1]) * c, a[2] + (b[2] - a[2]) * c];
  // critically damped spring: x, v, target, dt, period, damping
  const spring = (x, v, target, dt, period, damping) => {
    const w = TAU / Math.max(period, .02), steps = Math.max(1, Math.ceil(dt / (1 / 240))), h = dt / steps;
    let vel = v, pos = x;
    for (let i = 0; i < steps; i++) { vel += (w * w * (target - pos) - 2 * damping * w * vel) * h; pos += vel * h; }
    return [pos, vel];
  };
  const isControl = el => !!el && typeof el.closest === 'function' && !!el.closest('a,button,input,textarea,select,label,summary,[role=button],[contenteditable=true]');
  const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const DEFAULTS = {
    colors: ['#5227FF', '#FF9FFC'], backgroundColor: '#0a0a0a', pattern: 'stream', count: 10, size: .36, thickness: .22, bevel: .16,
    rim: .23, recess: .45, reeds: 96, reedDepth: .5, spacing: 1, speed: 1, turn: 90, spin: 0, twist: 0, rock: 42, ripple: .22,
    drift: 1, sway: 1, depth: 1, tilt: 12, angle: 0, pitch: 0, yaw: 0, centerX: 0, centerY: 0, ior: 1.45, dispersion: .5,
    density: .4, frost: .2, glow: 1, intensity: 1, lightAngle: 0, interactive: true, flick: 1, pulse: 1, parallax: .5, paused: false, quality: 1
  };

  function createCoins(host, props, eventTarget) {
    const T = window.THREE; if (!T) return null;
    const P = Object.assign({}, DEFAULTS, props || {});
    const target = eventTarget || host;
    const doc = host.ownerDocument, win = doc.defaultView || window;
    const canvas = doc.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none';
    host.prepend(canvas);
    let renderer;
    try { renderer = new T.WebGLRenderer({ canvas, alpha: false, antialias: false, powerPreference: 'high-performance' }); }
    catch (e) { canvas.remove(); return null; }
    if (!renderer.capabilities.isWebGL2) { renderer.dispose(); canvas.remove(); return null; }
    renderer.autoClear = false;
    const gl = renderer.getContext();
    const floatOk = renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float');
    const texType = floatOk ? T.HalfFloatType : T.UnsignedByteType;
    let samples = 0;
    try { const s = gl.getInternalformatParameter(gl.RENDERBUFFER, floatOk ? gl.RGBA16F : gl.RGBA8, gl.SAMPLES); samples = s && s.length ? Math.min(4, s[0]) : 0; } catch (e) { samples = 0; }

    // colour parsing through a 2d canvas (accepts any CSS colour)
    const c2 = doc.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const colorCache = new Map();
    const parseColor = s => {
      const hit = colorCache.get(s); if (hit) return hit;
      if (!c2 || !s) return null;
      c2.fillStyle = '#010203'; c2.fillStyle = s;
      if (String(c2.fillStyle) === '#010203' && s.trim().toLowerCase() !== '#010203') return null;
      c2.clearRect(0, 0, 1, 1); c2.fillRect(0, 0, 1, 1);
      const d = c2.getImageData(0, 0, 1, 1).data, out = [d[0] / 255, d[1] / 255, d[2] / 255, d[3] / 255];
      if (colorCache.size > 32) colorCache.clear(); colorCache.set(s, out); return out;
    };

    // geometry: 18 rings × 129 columns, lathe profile filled at sync time
    const pos = new Float32Array(6966), tru = new Float32Array(6966), smo = new Float32Array(6966);
    const posA = new T.BufferAttribute(pos, 3), truA = new T.BufferAttribute(tru, 3), smoA = new T.BufferAttribute(smo, 3);
    const index = []; const rings = [];
    for (let a = 0; a <= 8; a += 2) rings.push(a);
    for (let a = 16; a > 8; a -= 2) rings.push(a);
    for (const a of rings) for (let b = 0; b < 128; b++) { const c = 129 * a + b, d = (a + 1) * 129 + b; if (a > 0) index.push(c, c + 1, d); if (a < 16) index.push(c + 1, d + 1, d); }
    const offA = new T.InstancedBufferAttribute(new Float32Array(120), 3), quatA = new T.InstancedBufferAttribute(new Float32Array(160), 4), sclA = new T.InstancedBufferAttribute(new Float32Array(40), 1);
    offA.setUsage(T.DynamicDrawUsage); quatA.setUsage(T.DynamicDrawUsage); sclA.setUsage(T.DynamicDrawUsage);
    const geo = new T.InstancedBufferGeometry();
    geo.setAttribute('position', posA); geo.setAttribute('aTrue', truA); geo.setAttribute('aSmooth', smoA);
    geo.setAttribute('aOffset', offA); geo.setAttribute('aQuat', quatA); geo.setAttribute('aScale', sclA);
    geo.setIndex(index); geo.instanceCount = 0; geo.boundingSphere = new T.Sphere(new T.Vector3(), 1e9);
    let profileKey = '';
    const blank = new T.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); blank.needsUpdate = true;

    const U = {
      uViewProjection: { value: new T.Matrix4() }, uCamera: { value: new T.Vector3(0, 0, CAM_Z) }, uEnv: { value: blank }, uSoft: { value: blank },
      uEnvSize: { value: 1024 }, uSoftSize: { value: 128 }, uFrost: { value: .2 }, uShape: { value: new T.Vector3(.09, .02, .02) }, uIor: { value: 1.45 },
      uSpread: { value: .01 }, uSigma: { value: new T.Vector3() }, uBackdrop: { value: new T.Vector3() }, uAmbient: { value: new T.Vector3() },
      uPeak: { value: 3.5 }, uDome: { value: .12 }, uRecess: { value: new T.Vector2(.385, .03) }, uReeds: { value: new T.Vector2(96, .25) }
    };
    const coinMat = new T.ShaderMaterial({
      glslVersion: T.GLSL3, uniforms: U, vertexShader: VERT, fragmentShader: FRAG, depthTest: false, depthWrite: false, transparent: true, side: T.FrontSide,
      blending: T.CustomBlending, blendEquation: T.AddEquation, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor, blendSrcAlpha: T.OneFactor, blendDstAlpha: T.OneMinusSrcAlphaFactor
    });
    const coinMesh = new T.Mesh(geo, coinMat); coinMesh.frustumCulled = false;
    const scene = new T.Scene(); scene.add(coinMesh);
    const quadMat = (frag, uniforms) => new T.ShaderMaterial({ glslVersion: T.GLSL3, uniforms, vertexShader: QUAD, fragmentShader: frag, depthTest: false, depthWrite: false, blending: T.NoBlending });
    const envU = { uSize: { value: 1024 }, uLight: { value: new T.Vector3() }, uGlass: { value: new T.Vector3() }, uAngle: { value: 0 }, uInk: { value: 0 }, uPage: { value: new T.Vector3() } };
    const envMat = quadMat(ENV, envU);
    const softU = { uSource: { value: null }, uSourceSize: { value: 1024 }, uSize: { value: 128 }, uSpread: { value: .5 } };
    const softMat = quadMat(SOFT, softU);
    const downU = { uSource: { value: null }, uTexel: { value: new T.Vector2() }, uFirst: { value: 0 }, uInk: { value: 0 }, uThreshold: { value: 2.4 }, uPeak: { value: 3.5 }, uBackdrop: { value: new T.Vector3() } };
    const downMat = quadMat(DOWN, downU);
    const upU = { uSource: { value: null }, uBase: { value: null }, uTexel: { value: new T.Vector2() }, uKeep: { value: .42 } };
    const upMat = quadMat(UP, upU);
    const compU = { uScene: { value: null }, uBloom: { value: null }, uBackdrop: { value: new T.Vector3() }, uTint: { value: new T.Vector3(1, 1, 1) }, uGlow: { value: .6 }, uExposure: { value: 1 }, uInk: { value: 0 }, uSeed: { value: 0 } };
    const compMat = quadMat(COMP, compU);
    const quadGeo = new T.PlaneGeometry(2, 2); const quad = new T.Mesh(quadGeo, compMat); quad.frustumCulled = false;
    const quadScene = new T.Scene(); quadScene.add(quad);
    const ortho = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const cam = new T.PerspectiveCamera(30, 1, .1, 60); cam.position.set(0, 0, CAM_Z);
    const makeRT = (w, h, s) => new T.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), { type: texType, format: T.RGBAFormat, minFilter: T.LinearFilter, magFilter: T.LinearFilter, depthBuffer: false, stencilBuffer: false, generateMipmaps: false, samples: s });

    let envRT = null, softRT = null, sceneRT = null, downs = [], ups = [];
    let dead = false, lost = false, visible = true, raf = 0, lastT = 0;
    let W = 1, H = 1, dpr = 1, qual = 1, warm = 40, fCount = 0, fSlow = 0, fSum = 0, fLastAvg = 0, adapt = true;
    let clock = 0, phase = .37, seed = 0, count = 0, ink = false, envKey = '', backdrop = [.039, .039, .039];
    let px = 0, py = 0, yaw = 0, pitch = 0, yawV = 0, pitchV = 0, lastPtr = null, touch = null;
    const off = new Float32Array(120), qt = new Float32Array(160), scl = new Float32Array(40);
    const cx = new Float32Array(40), cy = new Float32Array(40), cr = new Float32Array(40);
    const ang = new Float32Array(40), hov = new Uint8Array(40), hovE = new Float32Array(40), vel = new Float32Array(40);
    const settle = new Float32Array(40).fill(NaN), axX = new Float32Array(40).fill(1), axY = new Float32Array(40);
    const pulseAt = new Float32Array(40).fill(Infinity), pulseAmt = new Float32Array(40), pulseX = new Float32Array(40), pulseY = new Float32Array(40);
    const order = [];
    const M4 = new T.Matrix4(), v1 = new T.Vector3(), v2 = new T.Vector3(), v3 = new T.Vector3(), nrm = new T.Vector3(), up = new T.Vector3(), posV = new T.Vector3();
    const q1 = new T.Quaternion(), qPar = new T.Quaternion(), qTmp = new T.Quaternion(), qAx = new T.Quaternion(), eul = new T.Euler(), axis = new T.Vector3();
    const now = () => win.performance.now() / 1e3;
    const running = () => visible && !doc.hidden && !P.paused && !reducedMotion();
    const interactive = () => P.interactive && !reducedMotion() && !P.paused && !dead && !lost;
    const wantDpr = () => Math.min(2 * clamp(num(P.quality, 1), .25, 1) * qual, Math.sqrt(5e6 / Math.max(1, W * H)));
    const freeRTs = () => { sceneRT && sceneRT.dispose(); downs.forEach(a => a.dispose()); ups.forEach(a => a.dispose()); sceneRT = null; downs = []; ups = []; };
    const blit = (mat, rt) => { quad.material = mat; renderer.setRenderTarget(rt); renderer.render(quadScene, ortho); };

    function buildProfile(h, bev, rimR, rec) {
      const key = `${h.toFixed(5)}|${bev.toFixed(5)}|${rimR.toFixed(5)}|${rec.toFixed(5)}`; if (key === profileKey) return; profileKey = key;
      const f = Math.SQRT1_2, g = h - rec;
      const top = [[0, g, 0, 1, 0, 1], [rimR, g, 0, 1, 0, 1], [rimR, g, -1, 0, -f, f], [rimR, h, -1, 0, 0, 1], [rimR, h, 0, 1, 0, 1], [.5 - bev, h, 0, 1, 0, 1], [.5 - bev, h, f, f, 0, 1], [.5, h - bev, f, f, 1, 0]];
      const edge = [[.5, h - bev, 1, 0, 1, 0], [.5, bev - h, 1, 0, 1, 0]];
      const all = [...top, ...edge, ...top.map(([a, b, c, d, e, f2]) => [a, -b, c, -d, e, -f2]).reverse()];
      all.forEach(([r, y, nx, ny, sx, sy], ring) => {
        for (let i = 0; i <= 128; i++) { const t = i / 128 * TAU, c = Math.cos(t), s = Math.sin(t), m = (129 * ring + i) * 3;
          pos[m] = r * c; pos[m + 1] = y; pos[m + 2] = r * s; tru[m] = nx * c; tru[m + 1] = ny; tru[m + 2] = nx * s; smo[m] = sx * c; smo[m + 1] = sy; smo[m + 2] = sx * s; }
      });
      posA.needsUpdate = truA.needsUpdate = smoA.needsUpdate = true;
    }

    function findBackdrop() {
      const c = parseColor(P.backgroundColor); if (c && c[3] > .5) return [c[0], c[1], c[2]];
      let el = host.parentElement;
      while (el) { const a = parseColor(win.getComputedStyle(el).backgroundColor); if (a && a[3] > .5) return [a[0], a[1], a[2]]; el = el.parentElement; }
      return [.039, .039, .039];
    }

    function place() {
      const pat = P.pattern, n = Math.round(clamp(num(P.count, 10), 1, 40)), asp = W / H, f = Math.min(1, asp);
      const size = 2 * clamp(num(P.size, .36), .04, 1.2) * f, spacing = clamp(num(P.spacing, 1), .2, 6), gap = spacing * size;
      const isRing = pat === 'ring';
      const twist = isRing ? Math.round(num(P.twist, 0) * n) / n : num(P.twist, 0), ripple = isRing ? Math.round(num(P.ripple, .22) * n) / n : num(P.ripple, .22);
      const spin = num(P.spin, 0), rock = clamp(num(P.rock, 42), -360, 360) * RAD, turn = num(P.turn, 90) * RAD, drift = num(P.drift, 1);
      const sway = clamp(num(P.sway, 1), 0, 3), depth = clamp(num(P.depth, 1), 0, 3), tilt = clamp(num(P.tilt, 12), -90, 90) * RAD;
      const D = phase, E = Math.hypot(1, asp) / 1.2713, tall = asp < .9;
      let base = 0, fit = 1, cols = 1, rows = 1;
      if (pat === 'stream') base = -Math.atan2(1, .82 * asp);
      else if (pat === 'helix') { base = tall ? -Math.PI / 2 : 0; fit = Math.min(1, ((tall ? asp : 1) - .06) / (size * (1.2 + 1.2 * sway))); }
      else if (pat === 'wave') { base = tall ? -Math.PI / 2 : 0; fit = Math.min(1, (2 * (tall ? 1 : asp) - .36) / ((n - 1) * gap + size)); }
      else if (pat === 'ring') fit = Math.min(1, (f - .05) / (n * gap / TAU + .55 * size));
      else if (pat === 'grid') { cols = Math.round(clamp(Math.sqrt(n * asp), 1, n)); rows = Math.ceil(n / cols); fit = Math.min(1, (2 * asp - .12) / ((cols - 1) * gap + size), 1.88 / ((rows - 1) * gap + size)); }
      eul.set(num(P.pitch, 0) * RAD, num(P.yaw, 0) * RAD, num(P.angle, 0) * RAD + base, 'YXZ'); qPar.setFromEuler(eul);
      eul.set(pitch, yaw, 0, 'YXZ'); qTmp.setFromEuler(eul); qPar.premultiply(qTmp);
      const ox = clamp(num(P.centerX, 0), -2, 2) * asp, oy = -clamp(num(P.centerY, 0), -2, 2), tanH = Math.tan(30 * RAD / 2);
      for (let i = 0; i < n; i++) {
        let x = 0, y = 0, z = 0, v = i, s = 1;
        nrm.set(1, 0, 0); up.set(0, 0, 1);
        if (pat === 'ring') { v = i + drift * D; const c = TAU * v / n + Math.PI / 2, e = n * gap / TAU; x = e * Math.cos(c); y = e * Math.sin(c); z = .5 * depth * size * Math.sin(TAU * (ripple * v - D)); nrm.set(-Math.sin(c), Math.cos(c), 0); }
        else if (pat === 'helix') { v = wrap(i + drift * D, n); const c = size * (.6 + 1.2 * sway), e = TAU * v / 8, fx = .6 * gap, hh = c * TAU / 8; x = (v - n / 2) * fx; y = c * Math.cos(e); z = c * depth * Math.sin(e); nrm.set(fx, -hh * Math.sin(e), hh * depth * Math.cos(e)).normalize(); up.set(0, Math.cos(e), Math.max(depth, .05) * Math.sin(e)); s = smooth(Math.min(v, n - v) / .85); }
        else if (pat === 'wave') { const c = TAU * (ripple * i - drift * D); x = (i - (n - 1) / 2) * gap; y = .8 * sway * size * Math.sin(c); z = .8 * depth * size * Math.cos(c); }
        else if (pat === 'grid') { const r = Math.floor(i / cols), c = i - r * cols, w = Math.min(cols, n - r * cols); v = c + r; x = (c - (w - 1) / 2) * gap; y = ((rows - 1) / 2 - r) * gap; z = .35 * depth * size * Math.sin(TAU * (ripple * v - drift * D)); nrm.set(Math.SQRT1_2, Math.SQRT1_2, 0); }
        else if (pat === 'vortex') { v = wrap(i + drift * D, n); const c = size / (.6 * f), gg = spacing * c, l = Math.log(1 + 1.15 * c) / TAU, nn = .72 * Math.hypot(1, asp), o = gg * v, p = nn * Math.exp(l * gg * (v - n)); x = p * Math.cos(o); y = p * Math.sin(o); z = .6 * depth * (p / nn - .5); nrm.set(l * Math.cos(o) - Math.sin(o), l * Math.sin(o) + Math.cos(o), 0).normalize(); s = c * p / size * smooth(Math.min(v, n - v) / .9); }
        else if (pat === 'float') { const c = rnd(3.1 * i + 1), f2 = rnd(5.7 * i + 2), g2 = rnd(7.3 * i + 3), w = TAU * drift * D;
          x = ((i + .5 + .6 * (rnd(1.7 * i + 5) - .5)) / n - .5) * 1.8 * asp * spacing; y = (fract(.5 + .618034 * i) - .5) * 1.6 * spacing; z = (c - .5) * 1.3 * depth;
          x += .07 * sway * Math.sin(w + TAU * f2); y += .1 * sway * Math.cos(w * (g2 > .5 ? 2 : 1) + TAU * g2); z += .12 * sway * depth * Math.sin(w + TAU * c);
          nrm.set(Math.cos(TAU * g2), Math.sin(TAU * g2), 0); s = .75 + .5 * rnd(9.1 * i + 4); }
        else { v = wrap(i + drift * D, n); const c = (v - .57 * n) * gap / 24;
          for (let k = 0; k < 24; k++) { const a = depth * slopeAt(x / E) / E, d = depth * slopeAt((x + .5 * c / Math.sqrt(1 + a * a)) / E) / E; x += c / Math.sqrt(1 + d * d); }
          const e = clamp(x / E, -2.86, 1.3), f2 = .676 + .146 * e; z = depth * ((.7369 - Math.sqrt(1 - f2 * f2)) / .146 + (x / E - e) * slopeAt(e));
          const g2 = TAU * x / (3.05 * E), hh = .19 * sway * E; y = hh * Math.sin(g2); nrm.set(1, hh * TAU / (3.05 * E) * Math.cos(g2), 0).normalize(); s = smooth(Math.min(v, n - v) / .85); }
        const wob = .72 * Math.sin(TAU * (D - ripple * v)) + .28 * Math.sin(TAU * (2 * D + 2 * ripple * v) + 1.3);
        const theta = turn + Math.PI * (twist * v + spin * D) + rock * wob;
        v1.crossVectors(up, nrm); if (v1.lengthSq() < 1e-8) v1.set(0, 1, 0); v1.normalize();
        up.crossVectors(nrm, v1).normalize(); up.multiplyScalar(Math.cos(tilt)).addScaledVector(v1, Math.sin(tilt)); v1.crossVectors(up, nrm).normalize();
        v2.copy(up).multiplyScalar(Math.cos(theta)).addScaledVector(nrm, Math.sin(theta)); v3.crossVectors(v1, v2);
        M4.makeBasis(v1, v2, v3); q1.setFromRotationMatrix(M4).premultiply(qPar);
        if (ang[i] !== 0) { axis.set(axX[i], axY[i], 0); q1.premultiply(qAx.setFromAxisAngle(axis, ang[i])); }
        posV.set(x * fit, y * fit, z * fit).applyQuaternion(qPar);
        const X = posV.x + ox, Y = posV.y + oy, Z = Math.min(posV.z, CAM_Z - .6), R = size * fit * s * (1 + .08 * hovE[i]);
        off[3 * i] = X; off[3 * i + 1] = Y; off[3 * i + 2] = Z; qt[4 * i] = q1.x; qt[4 * i + 1] = q1.y; qt[4 * i + 2] = q1.z; qt[4 * i + 3] = q1.w; scl[i] = R;
        const S = (CAM_Z - Z) * tanH;
        cx[i] = W / 2 + X / S * (H / 2); cy[i] = H / 2 - Y / S * (H / 2); cr[i] = .5 * R / S * (H / 2);
      }
      count = n; order.length = 0;
      for (let i = 0; i < n; i++) if (scl[i] > .004) order.push(i);
      order.sort((a, b) => off[3 * a + 2] - off[3 * b + 2]);
      const O = offA.array, Q = quatA.array, S2 = sclA.array;
      order.forEach((i, k) => { O[3 * k] = off[3 * i]; O[3 * k + 1] = off[3 * i + 1]; O[3 * k + 2] = off[3 * i + 2]; Q[4 * k] = qt[4 * i]; Q[4 * k + 1] = qt[4 * i + 1]; Q[4 * k + 2] = qt[4 * i + 2]; Q[4 * k + 3] = qt[4 * i + 3]; S2[k] = scl[i]; });
      offA.needsUpdate = quatA.needsUpdate = sclA.needsUpdate = true; geo.instanceCount = order.length;
    }

    function draw() {
      if (dead || lost || !sceneRT || !downs.length) return;
      const h = clamp(num(P.thickness, .22), .04, .7) / 2, bev = clamp(num(P.bevel, .16), .02, .95) * h;
      const rimR = clamp(.5 - .5 * clamp(num(P.rim, .23), 0, .45), .1, .5 - bev - .005), rec = P.rim > 0 ? clamp(num(P.recess, .45), 0, .85) * h : 0;
      buildProfile(h, bev, rimR, rec);
      backdrop = findBackdrop(); ink = .2126 * backdrop[0] + .7152 * backdrop[1] + .0722 * backdrop[2] > .5;
      const c0 = parseColor((P.colors && P.colors[0]) || DEFAULTS.colors[0]) || [.32, .15, 1, 1], c1 = parseColor((P.colors && P.colors[1]) || DEFAULTS.colors[1]) || [1, .62, .99, 1];
      const glass = [toLin(c0[0]), toLin(c0[1]), toLin(c0[2])], light = [toLin(c1[0]), toLin(c1[1]), toLin(c1[2])], page = [toLin(backdrop[0]), toLin(backdrop[1]), toLin(backdrop[2])];
      const mid = mix3(light, glass, .5), angle = num(P.lightAngle, 0) * RAD;
      const key = [glass.join(','), light.join(','), page.join(','), angle.toFixed(4), +ink].join('|');
      const dens = clamp(num(P.density, .4), 0, 4) * (ink ? 1.7 : 1), tint = mix3(glass, [1, 1, 1], .3);
      U.uSigma.value.set(-Math.log(clamp(tint[0], .03, 1)) * dens, -Math.log(clamp(tint[1], .03, 1)) * dens, -Math.log(clamp(tint[2], .03, 1)) * dens);
      U.uBackdrop.value.set(page[0], page[1], page[2]); U.uPeak.value = ink ? 1e4 : 3.5;
      const shade = [page[0] - .7 * glass[0], page[1] - .7 * glass[1], page[2] - .7 * glass[2]];
      if (ink) U.uAmbient.value.set(-.25 * shade[0], -.25 * shade[1], -.25 * shade[2]); else U.uAmbient.value.set(.9 * mid[0], .9 * mid[1], .9 * mid[2]);
      downU.uBackdrop.value.set(page[0], page[1], page[2]); downU.uInk.value = +ink; compU.uBackdrop.value.set(page[0], page[1], page[2]); compU.uInk.value = +ink;
      const tnt = mix3(glass, light, .6), tm = Math.max(tnt[0], tnt[1], tnt[2], .001);
      compU.uTint.value.set(.1 + .9 * tnt[0] / tm, .1 + .9 * tnt[1] / tm, .1 + .9 * tnt[2] / tm);
      if (key !== envKey || !envRT) {
        envKey = key;
        if (!envRT) { envRT = makeRT(1024, 1024, 0); envRT.texture.generateMipmaps = true; envRT.texture.minFilter = T.LinearMipmapLinearFilter; }
        if (!softRT) softRT = makeRT(128, 128, 0);
        envU.uLight.value.set(light[0], light[1], light[2]); envU.uGlass.value.set(glass[0], glass[1], glass[2]); envU.uAngle.value = angle; envU.uInk.value = +ink; envU.uPage.value.set(page[0], page[1], page[2]);
        blit(envMat, envRT); softU.uSource.value = envRT.texture; blit(softMat, softRT); U.uEnv.value = envRT.texture; U.uSoft.value = softRT.texture;
      }
      place();
      cam.aspect = W / H; cam.updateProjectionMatrix(); cam.updateMatrixWorld();
      U.uViewProjection.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      U.uShape.value.set(h, bev, bev); U.uRecess.value.set(rimR, rec); U.uReeds.value.set(Math.round(clamp(num(P.reeds, 96), 0, 400)), .5 * clamp(num(P.reedDepth, .5), 0, 1));
      const ior = clamp(num(P.ior, 1.45), 1.05, 2.4);
      U.uIor.value = ior; U.uFrost.value = clamp(num(P.frost, .2), 0, 1); U.uSpread.value = Math.min(.008 * clamp(num(P.dispersion, .5), 0, 4), ior - 1.02);
      renderer.setRenderTarget(sceneRT); renderer.setClearColor(0, 0); renderer.clear(); renderer.render(scene, cam);
      let src = sceneRT;
      downs.forEach((rt, i) => { downU.uSource.value = src.texture; downU.uTexel.value.set(1 / src.width, 1 / src.height); downU.uFirst.value = +(i === 0); blit(downMat, rt); src = rt; });
      let acc = downs[downs.length - 1];
      for (let i = downs.length - 2; i >= 0; i--) { upU.uSource.value = acc.texture; upU.uBase.value = downs[i].texture; upU.uTexel.value.set(1 / acc.width, 1 / acc.height); blit(upMat, ups[i]); acc = ups[i]; }
      compU.uScene.value = sceneRT.texture; compU.uBloom.value = acc.texture; compU.uGlow.value = .55 * clamp(num(P.glow, 1), 0, 3); compU.uExposure.value = clamp(num(P.intensity, 1), 0, 4); compU.uSeed.value = seed;
      blit(compMat, null);
    }

    const kick = (i, ax, ay, amt) => {
      if (ang[i] === 0 && vel[i] === 0) { axX[i] = ax; axY[i] = ay; vel[i] = amt; }
      else { const d = ax * axX[i] + ay * axY[i]; vel[i] += amt * (d >= 0 ? 1 : -1) * Math.max(Math.abs(d), .4); }
      vel[i] = clamp(vel[i], -30, 30); settle[i] = NaN;
    };

    function step(dt) {
      clock += dt; phase += dt * clamp(num(P.speed, 1), -8, 8) / 5; seed = (seed + .618034) % 1;
      const par = clamp(num(P.parallax, .5), 0, 2);
      [yaw, yawV] = spring(yaw, yawV, .2 * px * par, dt, .9, 1); [pitch, pitchV] = spring(pitch, pitchV, .14 * py * par, dt, .9, 1);
      const e = 1 - Math.exp(-9 * dt);
      for (let i = 0; i < 40; i++) hovE[i] += (hov[i] - hovE[i]) * e;
      for (let i = 0; i < 40; i++) {
        if (pulseAt[i] <= clock) { kick(i, pulseX[i], pulseY[i], pulseAmt[i]); pulseAt[i] = Infinity; }
        if (ang[i] === 0 && vel[i] === 0) continue;
        if (Math.abs(vel[i]) > 2.6) { vel[i] *= Math.exp(-1.5 * dt); ang[i] += vel[i] * dt; settle[i] = NaN; continue; }
        if (Number.isNaN(settle[i])) settle[i] = TAU * Math.round((ang[i] + .32 * vel[i]) / TAU);
        const [a, v] = spring(ang[i], vel[i], settle[i], dt, .75, 1);
        if (Math.abs(a - settle[i]) < .002 && Math.abs(v) < .02) { ang[i] = 0; vel[i] = 0; settle[i] = NaN; } else { ang[i] = a; vel[i] = v; }
      }
    }

    function frame(t) {
      raf = 0; if (dead || lost) return;
      const real = lastT ? Math.max(0, (t - lastT) / 1e3) : 0, dt = lastT ? Math.min(.05, real) : 1 / 60; lastT = t;
      step(dt);
      let resize = false;
      if (warm > 0) warm--; else if (real > 0 && adapt) { fCount++; fSum += real; if (real > .024) fSlow++; }
      if (fCount >= 60) { const avg = fSum / fCount, slow = fSlow > 36; fCount = 0; fSlow = 0; fSum = 0;
        if (fLastAvg > 0 && avg > .9 * fLastAvg) { qual = Math.min(1, qual / .8); adapt = false; resize = true; }
        else if (slow && qual > .5) { fLastAvg = avg; qual = Math.max(.5, .8 * qual); resize = true; } else fLastAvg = 0; }
      if (resize) layout(); else draw();
      if (running() && !raf) raf = win.requestAnimationFrame(frame);
    }
    const start = () => { if (!dead && !lost && !raf && running()) { lastT = 0; raf = win.requestAnimationFrame(frame); } };
    function layout() {
      if (dead) return;
      const b = host.getBoundingClientRect(); W = Math.max(1, host.clientWidth || b.width); H = Math.max(1, host.clientHeight || b.height);
      dpr = wantDpr(); warm = 24; renderer.setPixelRatio(dpr); renderer.setSize(W, H, false);
      const cw = canvas.width, ch = canvas.height; freeRTs(); sceneRT = makeRT(cw, ch, samples);
      const levels = Math.round(clamp(Math.floor(Math.log2(Math.min(cw, ch) / 8)), 3, 7));
      for (let i = 1; i <= levels; i++) { downs.push(makeRT(cw >> i, ch >> i, 0)); ups.push(makeRT(cw >> i, ch >> i, 0)); }
      draw(); start();
    }
    const local = (x, y) => { const d = host.getBoundingClientRect(); return d.width <= 0 || d.height <= 0 ? null : { x: (x - d.left) * (W / d.width), y: (y - d.top) * (H / d.height) }; };
    function move(x, y) {
      const p = interactive() ? local(x, y) : null; if (!p) { lastPtr = null; return; }
      px = clamp(p.x / W * 2 - 1, -1, 1); py = clamp(p.y / H * 2 - 1, -1, 1);
      const t = now(), prev = lastPtr; lastPtr = { x: p.x, y: p.y, t };
      const fl = clamp(num(P.flick, 1), 0, 3); let changed = false;
      for (let i = 0; i < count; i++) { const r = cr[i], dx = p.x - cx[i], dy = p.y - cy[i], inside = r >= 3 && dx * dx + dy * dy <= r * r;
        if (inside && !hov[i]) { hov[i] = 1; changed = true; if (fl > 0 && Math.abs(vel[i]) < 2.6) { const mx = prev ? p.x - prev.x : 1, my = prev ? p.y - prev.y : 0, m = Math.hypot(mx, my) || 1; kick(i, my / m, mx / m, 9 * fl); } }
        else if (!inside && hov[i]) { hov[i] = 0; changed = true; } }
      if (changed) start(); if (!prev || fl <= 0) return;
      const mx = p.x - prev.x, my = p.y - prev.y, m = Math.hypot(mx, my); if (m < .5) return;
      const speed = m / Math.max(t - prev.t, .004) / Math.min(W, H), midx = (p.x + prev.x) / 2, midy = (p.y + prev.y) / 2;
      for (let i = 0; i < count; i++) { const r = cr[i]; if (r < 3) continue; const dx = midx - cx[i], dy = midy - cy[i]; if (dx * dx + dy * dy > r * r) continue;
        kick(i, my / m, mx / m, clamp(9 * speed, 1.5, 24) * fl * Math.min(m / (2 * r), 1)); }
      start();
    }
    function pulse(x, y, amt) {
      if (!interactive() || amt <= 0) return; const d = Math.min(W, H);
      for (let i = 0; i < count; i++) { const dx = cx[i] - x, dy = cy[i] - y, h = Math.hypot(dx, dy), ax = h > 1 ? dx / h : 1, ay = h > 1 ? dy / h : 0;
        pulseAt[i] = clock + h / d * .55; pulseAmt[i] = 15 * amt / (1 + h / d * 1.6); pulseX[i] = ay; pulseY[i] = ax; }
      start();
    }
    const leave = () => { px = 0; py = 0; lastPtr = null; hov.fill(0); };
    const onMove = e => { if (e.pointerType !== 'touch') move(e.clientX, e.clientY); };
    const onDown = e => { if (e.pointerType === 'touch' || e.button !== 0 || isControl(e.target)) return; const p = local(e.clientX, e.clientY); if (p) pulse(p.x, p.y, clamp(num(P.pulse, 1), 0, 3)); };
    const onLeave = e => { if (e.pointerType !== 'touch') leave(); };
    const onTS = e => { const t = e.changedTouches[0]; if (t) { touch = { id: t.identifier, x: t.clientX, y: t.clientY, t: now() }; lastPtr = null; move(t.clientX, t.clientY); } };
    const onTM = e => { const t = Array.from(e.touches).find(a => !touch || a.identifier === touch.id) || e.touches[0]; if (t) move(t.clientX, t.clientY); };
    const onTE = e => { const c = touch; touch = null; leave(); if (!c || isControl(e.target)) return; const t = Array.from(e.changedTouches).find(a => a.identifier === c.id);
      if (!t || Math.hypot(t.clientX - c.x, t.clientY - c.y) > 10 || now() - c.t > .5) return; const p = local(t.clientX, t.clientY); if (p) pulse(p.x, p.y, clamp(num(P.pulse, 1), 0, 3)); };
    const onTC = () => { touch = null; leave(); };
    const onVis = () => { lastT = 0; if (!doc.hidden) start(); };
    const onLost = e => { e.preventDefault(); lost = true; win.cancelAnimationFrame(raf); raf = 0; };
    const onRestored = () => { lost = false; envRT = null; softRT = null; envKey = ''; sceneRT = null; downs = []; ups = []; layout(); };
    target.addEventListener('pointermove', onMove); target.addEventListener('pointerdown', onDown); target.addEventListener('pointerleave', onLeave);
    target.addEventListener('touchstart', onTS, { passive: true }); target.addEventListener('touchmove', onTM, { passive: true }); target.addEventListener('touchend', onTE, { passive: true }); target.addEventListener('touchcancel', onTC, { passive: true });
    doc.addEventListener('visibilitychange', onVis); canvas.addEventListener('webglcontextlost', onLost); canvas.addEventListener('webglcontextrestored', onRestored);
    const ro = new ResizeObserver(layout); ro.observe(host);
    const io = new IntersectionObserver(es => { visible = es.some(e => e.isIntersecting); lastT = 0; if (visible) start(); }, { rootMargin: '80px' }); io.observe(host);
    const mo = new MutationObserver(() => { if (!dead && !lost && !raf) draw(); }); mo.observe(doc.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    const rm = win.matchMedia('(prefers-reduced-motion: reduce)'); const onRM = () => { if (!raf) draw(); start(); }; rm.addEventListener('change', onRM);
    layout();
    return {
      set(next) { Object.assign(P, next || {}); if (dead || lost) return; if (Math.abs(wantDpr() - dpr) > .001) return layout(); if (!raf) draw(); start(); },
      circles() { const o = []; for (let i = 0; i < count; i++) o.push([Math.round(cx[i]), Math.round(cy[i]), Math.round(cr[i]), +scl[i].toFixed(3), +off[3*i+2].toFixed(2)]); return { W, H, ink, order: order.slice(), circles: o }; },
      pulse(x = .5, y = .5) { pulse(clamp(x, 0, 1) * W, clamp(y, 0, 1) * H, clamp(num(P.pulse, 1), 0, 3) || 1); },
      destroy() {
        dead = true; win.cancelAnimationFrame(raf); raf = 0;
        target.removeEventListener('pointermove', onMove); target.removeEventListener('pointerdown', onDown); target.removeEventListener('pointerleave', onLeave);
        target.removeEventListener('touchstart', onTS); target.removeEventListener('touchmove', onTM); target.removeEventListener('touchend', onTE); target.removeEventListener('touchcancel', onTC);
        doc.removeEventListener('visibilitychange', onVis); canvas.removeEventListener('webglcontextlost', onLost); canvas.removeEventListener('webglcontextrestored', onRestored);
        rm.removeEventListener('change', onRM); ro.disconnect(); io.disconnect(); mo.disconnect(); freeRTs();
        envRT && envRT.dispose(); softRT && softRT.dispose(); blank.dispose(); geo.dispose(); quadGeo.dispose();
        [coinMat, envMat, softMat, downMat, upMat, compMat].forEach(m => m.dispose()); renderer.dispose(); renderer.forceContextLoss(); canvas.remove();
      }
    };
  }
  window.createCoins = createCoins;
})();
