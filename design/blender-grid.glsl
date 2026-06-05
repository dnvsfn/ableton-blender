// Blender-viewport FLOOR for the Sync header (grid + red/green axes ONLY).
// The cube is a separate node (orbit-cube.glsl), rendered centred so it stays a
// real, undistorted cube. This floor uses the same AZ/EL as the cube and a LENS
// SHIFT (not a camera truck) to slide the axis crossing under the cube at the
// left — lens shift keeps real perspective convergence without distorting.

/** @resolution */
uniform vec2 u_resolution;

// View angle measured from the reference screenshot's axes — matches orbit-cube.glsl.
const float AZ = 0.384;     // azimuth (~22°)
const float EL = 0.42;      // elevation (~24°)
const float DIST  = 9.0;    // perspective convergence
const float FOCAL = 5.0;    // lens
const float SHIFTX = 5.14;  // lens shift → axis crossing lands under the cube (left)
const float SHIFTY = 0.0;
const float GRID = 1.5;     // grid cells per world unit (cells 2× larger / spaced out)

float gridLine(float c, float w) {
  float d = 0.5 - abs(fract(c) - 0.5);
  return smoothstep(w, 0.0, d);
}

void main() {
  vec2 res = u_resolution;
  vec2 uv = (gl_FragCoord.xy - 0.5 * res) / res.y;

  vec3 ro = DIST * vec3(sin(AZ) * cos(EL), sin(EL), cos(AZ) * cos(EL));
  vec3 fwd = normalize(-ro);
  vec3 right = normalize(cross(fwd, vec3(0.0, 1.0, 0.0)));
  vec3 up = cross(right, fwd);
  vec3 rd = normalize((uv.x + SHIFTX) * right + (uv.y + SHIFTY) * up + FOCAL * fwd);

  vec3 sky = mix(vec3(0.125, 0.15, 0.195), vec3(0.16, 0.195, 0.25), clamp(uv.y * 1.4 + 0.5, 0.0, 1.0));
  vec3 col = sky;

  if (rd.y < -0.0015) {
    float df = -ro.y / rd.y;
    vec3 hit = ro + rd * df;
    float gcx = hit.x * GRID, gcz = hit.z * GRID;
    float lw = 0.011 + df * 0.0022;   // thinner grid lines
    float g = max(gridLine(gcx, lw), gridLine(gcz, lw));
    float fade = clamp(1.0 - df * 0.03, 0.0, 1.0);

    vec3 floorCol = mix(vec3(0.13, 0.155, 0.20), vec3(0.105, 0.125, 0.165), clamp(df * 0.05, 0.0, 1.0));
    col = mix(floorCol, vec3(0.34, 0.39, 0.46), g * fade);

    float aw = 0.011 + df * 0.0022;   // thinner axes (match the grid line weight)
    float rAxis = 1.0 - smoothstep(aw * 0.55, aw, abs(hit.z));
    col = mix(col, vec3(0.80, 0.30, 0.28), rAxis * fade);   // red (X)
    float gAxis = 1.0 - smoothstep(aw * 0.55, aw, abs(hit.x));
    col = mix(col, vec3(0.32, 0.66, 0.36), gAxis * fade);   // green (Y)
  }

  // Gradient fade-out toward the right → the grid melts into the panel behind it.
  // Fade to the panel colour toward the right (opaque — alpha isn't honoured here).
  float fx = gl_FragCoord.x / res.x;
  vec3 panelBg = vec3(0.078, 0.094, 0.110);       // #14181c (the dialog panel)
  col = mix(col, panelBg, smoothstep(0.5, 0.95, fx));
  gl_FragColor = vec4(col, 1.0);
}
