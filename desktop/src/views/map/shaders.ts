// The programs that draw the network on the graphics card. Shapes are not made of triangles: each
// pixel asks how far away it is from the edge of a shape. So edges are sharp at every zoom.

const view = `#version 300 es
precision highp float;
/** The middle of the window, and half of its size, in the units of the picture. */
uniform vec4 u_view;
/** Pixels of the screen for each unit. */
uniform float u_scale;
`;

const project = `
vec4 project(vec2 place) {
  vec2 at = (place - u_view.xy) / u_view.zw;
  return vec4(at.x, -at.y, 0.0, 1.0);
}
`;

/**
 * Networks are sheer cloth. It spans between its containers, and their weight pulls on its threads.
 * This only says how much thread and how much cloth there is at each pixel. The light comes later.
 * Where two networks overlap, the threads of both are there.
 */
export const cloth = {
  vertex: `${view}${project}
layout(location = 0) in vec4 a_box;
/** The first part and the number of parts in u_parts, the direction of the threads, and the opacity. */
layout(location = 1) in vec4 a_parts;
out vec2 v_place;
flat out vec4 v_parts;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  v_place = mix(a_box.xy, a_box.zw, corner);
  v_parts = a_parts;
  gl_Position = project(v_place);
}`,
  fragment: `${view}
uniform sampler2D u_parts;
in vec2 v_place;
flat in vec4 v_parts;
out vec4 amount;

const float SOFT = 64.0;
/** Between two threads. If that is only a few pixels, there are half as many. */
const float PITCH = 6.0;
const float CLOSEST = 7.0;

/** The smaller one, with a round transition between the two. */
float melt(float a, float b, float soft) {
  float h = max(soft - abs(a - b), 0.0) / soft;
  return min(a, b) - h * h * soft * 0.25;
}

vec4 part(int index) {
  int width = textureSize(u_parts, 0).x;
  return texelFetch(u_parts, ivec2(index % width, index / width), 0);
}

void main() {
  float distance = 1e5;
  float outside = 1e5;
  vec2 woven = v_place;
  int first = int(v_parts.x);
  int count = int(v_parts.y);
  for (int i = first; i < first + count; i++) {
    vec4 ends = part(i * 2);
    vec4 more = part(i * 2 + 1);
    vec2 along = ends.zw - ends.xy;
    vec2 off = v_place - ends.xy;
    float t = clamp(dot(off, along) / max(dot(along, along), 1e-4), 0.0, 1.0);
    float d = length(off - along * t) - more.x;
    if (more.z > 0.5) {
      outside = min(outside, d);
    } else {
      distance = melt(distance, d, SOFT);
      if (more.y > 0.0) woven += off * more.y * exp(-dot(off, off) / (2.0 * more.w * more.w));
    }
  }
  // Containers that are not in this network keep it away.
  distance = -melt(-distance, outside, 22.0);
  // In pixels. Where the edges of two containers melt into each other, the distance grows slowly.
  float edge = distance / max(length(vec2(dFdx(distance), dFdy(distance))), 1e-3);
  if (distance > 1.0) discard;

  float inside = 1.0 - smoothstep(-0.5, 0.5, edge);
  float hem = 1.0 - smoothstep(0.5, 1.4, abs(edge + 0.7));
  float pitch = PITCH * exp2(ceil(max(0.0, log2(CLOSEST / (PITCH * u_scale)))));
  float along = dot(woven, vec2(-sin(v_parts.z), cos(v_parts.z))) / pitch;
  float thread = 1.0 - smoothstep(0.0, 1.0, abs(fract(along + 0.5) - 0.5) / fwidth(along));
  // The threads end softly.
  thread *= smoothstep(0.0, 16.0, -distance);
  amount = vec4(thread, inside, hem, 0.0) * v_parts.w;
}`,
};

export const LIGHTS = 24;

/** Shows the cloth. It is nearly invisible, and catches the light of the data that runs past. */
export const shine = {
  vertex: `${view}
out vec2 v_place;
void main() {
  vec2 at = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  v_place = u_view.xy + at * vec2(1.0, -1.0) * u_view.zw;
  gl_Position = vec4(at, 0.0, 1.0);
}`,
  fragment: `${view}
uniform sampler2D u_cloth;
/** Where it is, how strong, and 1 for a reply. */
uniform vec4 u_lights[${LIGHTS}];
uniform int u_count;
uniform vec3 u_ink;
uniform vec3 u_request;
uniform vec3 u_reply;
/** Of the threads, the cloth and the hem. */
uniform vec3 u_opacity;
in vec2 v_place;
out vec4 color;
void main() {
  vec4 cloth = texelFetch(u_cloth, ivec2(gl_FragCoord.xy), 0);
  if (cloth.x + cloth.y + cloth.z <= 0.0) discard;
  float light = 0.0;
  float reply = 0.0;
  for (int i = 0; i < u_count; i++) {
    vec2 off = v_place - u_lights[i].xy;
    float near = u_lights[i].z * exp(-dot(off, off) / 3200.0);
    light += near;
    reply += near * u_lights[i].w;
  }
  vec3 lit = mix(u_request, u_reply, reply / max(light, 1e-4));
  light = 1.0 - exp(-light);
  vec4 sum = vec4(u_ink, 1.0) * min(1.0, cloth.y) * u_opacity.y;
  vec4 hem = vec4(mix(u_ink, lit, light), 1.0) * min(1.0, cloth.z * (u_opacity.z + light * 0.3));
  sum = hem + sum * (1.0 - hem.a);
  vec4 thread = vec4(mix(u_ink, lit, light), 1.0) * min(1.0, cloth.x * (u_opacity.x + light * 0.8));
  color = thread + sum * (1.0 - thread.a);
}`,
};

/** Threads, and what runs through them. */
export const RIBBON_STEPS = 32;
export const ribbons = {
  vertex: `${view}${project}
layout(location = 0) in vec4 a_start;
layout(location = 1) in vec4 a_end;
/** Which part of the curve, from 0 to 1, and how wide it is. */
layout(location = 2) in vec3 a_span;
layout(location = 3) in vec4 a_color;
/** How much of the width and the color there is at both ends. */
layout(location = 4) in vec2 a_ends;
out float v_side;
out float v_strength;
flat out float v_half;
flat out vec4 v_color;
void main() {
  float along = float(gl_VertexID / 2) / ${RIBBON_STEPS}.0;
  float side = float(gl_VertexID % 2) * 2.0 - 1.0;
  float t = mix(a_span.x, a_span.y, along);
  float s = 1.0 - t;
  vec2 p0 = a_start.xy, p1 = a_start.zw, p2 = a_end.xy, p3 = a_end.zw;
  vec2 place = s * s * s * p0 + 3.0 * s * s * t * p1 + 3.0 * s * t * t * p2 + t * t * t * p3;
  vec2 tangent = s * s * (p1 - p0) + 2.0 * s * t * (p2 - p1) + t * t * (p3 - p2);
  vec2 normal = normalize(vec2(-tangent.y, tangent.x) + vec2(1e-5, 0.0));
  v_half = a_span.z * 0.5;
  v_side = side * (v_half + 1.5 / u_scale);
  v_color = a_color;
  v_strength = mix(a_ends.x, a_ends.y, along);
  gl_Position = project(place + normal * v_side);
}`,
  fragment: `${view}
in float v_side;
in float v_strength;
flat in float v_half;
flat in vec4 v_color;
out vec4 color;
void main() {
  float pixel = 1.0 / u_scale;
  float half_width = v_half * v_strength;
  float alpha = 1.0 - smoothstep(half_width - pixel * 0.5, half_width + pixel * 0.5, abs(v_side));
  // What is thinner than a pixel is paler instead.
  alpha *= min(1.0, half_width * 2.0 / pixel);
  alpha *= v_strength * v_strength;
  color = vec4(v_color.rgb, 1.0) * v_color.a * alpha;
}`,
};

/** Discs, rings and glows. */
export const shapes = {
  vertex: `${view}${project}
/** The middle, the radius, and how far it fades out. 0 is a sharp edge, and less than 0 fades from the middle to the edge. */
layout(location = 0) in vec4 a_place;
layout(location = 1) in vec4 a_fill;
layout(location = 2) in vec4 a_stroke;
/** The width of the ring, and how many dashes it has. */
layout(location = 3) in vec2 a_ring;
out vec2 v_local;
flat out vec4 v_place;
flat out vec4 v_fill;
flat out vec4 v_stroke;
flat out vec2 v_ring;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  v_local = corner * (a_place.z + max(a_place.w, 0.0) + a_ring.x + 1.5 / u_scale);
  v_place = a_place;
  v_fill = a_fill;
  v_stroke = a_stroke;
  v_ring = a_ring;
  gl_Position = project(a_place.xy + v_local);
}`,
  fragment: `${view}
in vec2 v_local;
flat in vec4 v_place;
flat in vec4 v_fill;
flat in vec4 v_stroke;
flat in vec2 v_ring;
out vec4 color;
const float TURN = 6.28318530718;
void main() {
  float pixel = 1.0 / u_scale;
  float from_middle = length(v_local);
  float distance = from_middle - v_place.z;
  float body = 1.0 - smoothstep(-pixel * 0.5, pixel * 0.5, distance);
  if (v_place.w > 0.0) {
    float fade = clamp(1.0 - max(distance, 0.0) / v_place.w, 0.0, 1.0);
    body = fade * fade * fade;
  } else if (v_place.w < 0.0) {
    body *= 1.0 - smoothstep(0.0, 1.0, from_middle / v_place.z);
  }
  vec4 sum = vec4(v_fill.rgb, 1.0) * v_fill.a * body;
  if (v_ring.x > 0.0) {
    float ring = 1.0 - smoothstep(v_ring.x * 0.5 - pixel * 0.5, v_ring.x * 0.5 + pixel * 0.5, abs(distance));
    ring *= min(1.0, v_ring.x / pixel);
    if (v_ring.y > 0.0) {
      float around = fract(atan(v_local.y, v_local.x) / TURN) * v_ring.y;
      float one = pixel * v_ring.y / max(from_middle * TURN, 1e-3);
      ring *= smoothstep(-one, one, 0.29 - abs(fract(around) - 0.5));
    }
    vec4 stroke = vec4(v_stroke.rgb, 1.0) * v_stroke.a * ring;
    sum = stroke + sum * (1.0 - stroke.a);
  }
  color = sum;
}`,
};
