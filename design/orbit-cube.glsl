// Static "default cube" for the Sync header logo. Rendered from the SAME camera
// (pitch/yaw) as blender-grid.glsl so the cube sits at exactly the grid's angle,
// matching Blender's default 3/4 startup view. Plain GRAY solid-mode shading,
// NO selection outline. 2x2 supersampled. Transparent background.

/** @resolution */
uniform vec2 u_resolution;

// View angle measured from the reference screenshot's axes — keep in sync with
// blender-grid.glsl. Azimuth ~22°, elevation ~24° (front face dominant, shallow
// green / steep red axes).
const float AZ = 0.384;    // azimuth (~22°)
const float EL = 0.42;     // elevation (~24°)
const float DIST  = 8.3;   // telephoto so the cube reads flat (low FOV); same AZ/EL as the grid
const float FOCAL = 5.0;   // FOCAL/DIST ratio matches the grid → same perspective character

float sdBox(vec3 p, vec3 b) {
  vec3 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}

float map(vec3 p) { return sdBox(p, vec3(1.0)); }   // fills the (enlarged) logo node, uncropped

vec3 calcNormal(vec3 p) {
  vec2 e = vec2(0.0012, 0.0);
  return normalize(vec3(
    map(p + e.xyy) - map(p - e.xyy),
    map(p + e.yxy) - map(p - e.yxy),
    map(p + e.yyx) - map(p - e.yyx)
  ));
}

vec4 shade(vec2 uv) {
  // Orbit camera aimed at the origin — same AZ/EL as the grid floor.
  vec3 ro = DIST * vec3(sin(AZ) * cos(EL), sin(EL), cos(AZ) * cos(EL));
  vec3 fwd = normalize(-ro);
  vec3 right = normalize(cross(fwd, vec3(0.0, 1.0, 0.0)));
  vec3 up = cross(right, fwd);
  vec3 rd = normalize(uv.x * right + uv.y * up + FOCAL * fwd);

  float d = 0.0, hit = 0.0;
  vec3 p;
  for (int i = 0; i < 80; i++) {
    p = ro + rd * d;
    float s = map(p);
    if (s < 0.0007) { hit = 1.0; break; }
    d += s;
    if (d > 12.0) break;
  }
  if (hit < 0.5) return vec4(0.0);

  vec3 n = calcNormal(p);

  // Blender solid-mode shading: key light from up-and-to-the-side + soft fill.
  // Top face brightest, big front face a clear MEDIUM gray, grazing side darker.
  float key  = clamp(dot(n, normalize(vec3(0.42, 0.80, -0.42))), 0.0, 1.0);
  float fill = clamp(dot(n, normalize(vec3(-0.55, 0.35, 0.55))), 0.0, 1.0);
  float lum  = clamp(0.40 + 0.46 * key + 0.12 * fill, 0.0, 0.82);

  float fres = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 3.5);
  lum *= (1.0 - 0.15 * fres);           // faint cool rim for separation (no orange)

  vec3 col = lum * vec3(0.97, 1.0, 1.06);   // subtle blue-ish cast to match the panel
  return vec4(col, 1.0);
}

void main() {
  float m = min(u_resolution.x, u_resolution.y);
  vec2 base = (2.0 * gl_FragCoord.xy - u_resolution.xy) / m;
  float px = 2.0 / m;
  vec4 acc = vec4(0.0);
  for (int j = 0; j < 2; j++) {
    for (int i = 0; i < 2; i++) {
      vec2 o = (vec2(float(i), float(j)) - 0.5) * 0.5 * px;
      acc += shade(base + o);
    }
  }
  gl_FragColor = acc / 4.0;
}
