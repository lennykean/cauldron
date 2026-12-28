// Draws cloth, threads and shapes. It knows nothing about containers.

import type { Color } from '../../ui/colors.ts';
import type { View } from './camera.ts';
import type { Curve } from './curves.ts';
import type { Place } from './layout.ts';
import { cloth, LIGHTS, RIBBON_STEPS, ribbons, shapes, shine } from './shaders.ts';

const PARTS_WIDTH = 256;

/** A list of numbers for the graphics card that only grows, so that a frame needs no new memory. */
class Batch {
  data = new Float32Array(1024);
  length = 0;

  push(...values: number[]): void {
    if (this.length + values.length > this.data.length) {
      const larger = new Float32Array(this.data.length * 2);
      larger.set(this.data);
      this.data = larger;
    }
    this.data.set(values, this.length);
    this.length += values.length;
  }
}

/** What the cloth looks like. The opacities are those of its threads, of itself and of its hem. */
export interface ClothStyle {
  ink: Color;
  request: Color;
  reply: Color;
  opacity: readonly [threads: number, cloth: number, hem: number];
}

/** One network, while its parts are listed. */
export interface Cloth {
  /** A container that lies on it. `weight` is how much it pulls, from 0 to 1, and `reach` how far that can be seen. */
  under(at: Place, radius: number, weight: number, reach: number): void;
  between(from: Place, to: Place, radius: number): void;
  /** A container that is not in this network. */
  keepAway(at: Place, radius: number): void;
  end(): void;
}

/** Everything in one picture. */
export class Frame {
  readonly cloths = new Batch();
  readonly parts = new Batch();
  readonly glows = new Batch();
  readonly ribbons = new Batch();
  readonly sparks = new Batch();
  readonly shapes = new Batch();
  readonly lights = new Float32Array(LIGHTS * 4);
  lightCount = 0;

  /** Everything but the cloth, which only changes when containers move. */
  clear(): void {
    for (const batch of [this.glows, this.ribbons, this.sparks, this.shapes]) batch.length = 0;
    this.lightCount = 0;
  }

  clearCloths(): void {
    this.cloths.length = this.parts.length = 0;
  }

  ribbon(curve: Curve, from: number, to: number, width: number, color: Color, opacity = 1): void {
    pushRibbon(this.ribbons, curve, from, to, width, color, opacity, 1, 1);
  }

  /** Data on a thread, above all threads. `tail` and `head` are how strong it is at both ends. */
  spark(curve: Curve, from: number, to: number, width: number, color: Color, tail = 0, head = 1): void {
    pushRibbon(this.sparks, curve, from, to, width, color, 1, tail, head);
  }

  disc({ x, y }: Place, radius: number, [r, g, b, a]: Color, opacity = 1): void {
    this.shapes.push(x, y, radius, 0, r, g, b, a * opacity, 0, 0, 0, 0, 0, 0);
  }

  /** Strong in the middle, and nothing at the edge. */
  ember({ x, y }: Place, radius: number, [r, g, b, a]: Color, opacity = 1): void {
    this.shapes.push(x, y, radius, -1, r, g, b, a * opacity, 0, 0, 0, 0, 0, 0);
  }

  ring({ x, y }: Place, radius: number, width: number, [r, g, b, a]: Color, opacity = 1, dashes = 0): void {
    this.shapes.push(x, y, radius, 0, 0, 0, 0, 0, r, g, b, a * opacity, width, dashes);
  }

  glow({ x, y }: Place, radius: number, fade: number, [r, g, b, a]: Color, opacity = 1): void {
    this.glows.push(x, y, radius, fade, r, g, b, a * opacity, 0, 0, 0, 0, 0, 0);
  }

  /** Falls on the cloth. */
  light({ x, y }: Place, strength: number, reply: boolean): void {
    if (this.lightCount < LIGHTS) this.lights.set([x, y, strength, reply ? 1 : 0], this.lightCount++ * 4);
  }

  /** `angle` is the direction of the threads. */
  cloth(angle: number, opacity: number): Cloth {
    const first = this.parts.length / 8;
    const box = [Infinity, Infinity, -Infinity, -Infinity] as [number, number, number, number];
    const part = (from: Place, to: Place, radius: number, weight: number, away: boolean, reach: number) => this.parts.push(from.x, from.y, to.x, to.y, radius, weight, away ? 1 : 0, reach);
    const grow = ({ x, y }: Place, reach: number) => {
      box[0] = Math.min(box[0], x - reach);
      box[1] = Math.min(box[1], y - reach);
      box[2] = Math.max(box[2], x + reach);
      box[3] = Math.max(box[3], y + reach);
    };
    return {
      under(at, radius, weight, reach) {
        part(at, at, radius, weight, false, reach);
        grow(at, radius + 18);
      },
      between(from, to, radius) {
        part(from, to, radius, 0, false, 1);
        for (const at of [from, to]) grow(at, radius + 18);
      },
      keepAway: (at, radius) => part(at, at, radius, 0, true, 1),
      end: () => this.cloths.push(...box, first, this.parts.length / 8 - first, angle, opacity),
    };
  }
}

function pushRibbon(batch: Batch, [p0, p1, p2, p3]: Curve, from: number, to: number, width: number, [r, g, b, a]: Color, opacity: number, tail: number, head: number): void {
  batch.push(p0.x, p0.y, p1.x, p1.y, p2.x, p2.y, p3.x, p3.y, from, to, width, r, g, b, a * opacity, tail, head);
}

interface Program {
  program: WebGLProgram;
  array: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  /** How many numbers one instance has. */
  stride: number;
  places: Map<string, WebGLUniformLocation | null>;
}

/** Whether this browser can do it at all. Whether it gets the graphics card is another question. */
export const isAbleToDraw = (): boolean => 'WebGL2RenderingContext' in globalThis;

export class Renderer {
  readonly #gl: WebGL2RenderingContext;
  readonly #cloth: Program;
  readonly #shine: Program;
  readonly #ribbons: Program;
  readonly #shapes: Program;
  readonly #parts: WebGLTexture;
  /** How much cloth there is at each pixel. It stays as long as nothing moves. */
  readonly #woven: WebGLTexture;
  readonly #loom: WebGLFramebuffer;
  #wovenFor = '';

  /** Throws without a context for WebGL 2, and says why. */
  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: true, powerPreference: 'low-power' });
    if (!gl) throw new Error(isAbleToDraw() ? 'The browser could not get the graphics card' : 'This browser has no WebGL 2');
    this.#gl = gl;
    this.#cloth = this.#program(cloth, [4, 4]);
    this.#shine = this.#program(shine, []);
    this.#ribbons = this.#program(ribbons, [4, 4, 3, 4, 2]);
    this.#shapes = this.#program(shapes, [4, 4, 4, 2]);
    this.#parts = this.#texture();
    this.#woven = this.#texture();
    this.#loom = gl.createFramebuffer()!;
    gl.enable(gl.BLEND);
  }

  /** `version` has to be another one when the cloth has changed. */
  draw(frame: Frame, version: number, { x, y, zoom }: View, density: number, style: ClothStyle): void {
    const gl = this.#gl;
    const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;
    if (!width || !height || gl.isContextLost()) return;
    const scale = zoom * density;
    for (const each of [this.#cloth, this.#shine, this.#ribbons, this.#shapes]) {
      gl.useProgram(each.program);
      gl.uniform4f(this.#uniform(each, 'u_view'), x, y, width / scale / 2, height / scale / 2);
      gl.uniform1f(this.#uniform(each, 'u_scale'), scale);
    }
    gl.viewport(0, 0, width, height);
    const wanted = [version, width, height, x, y, scale].join();
    if (this.#wovenFor !== wanted) this.#weave(frame, width, height);
    this.#wovenFor = wanted;

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    if (frame.cloths.length) this.#light(frame, style);
    this.#instances(this.#shapes, frame.glows, 4);
    this.#instances(this.#ribbons, frame.ribbons, (RIBBON_STEPS + 1) * 2);
    this.#instances(this.#ribbons, frame.sparks, (RIBBON_STEPS + 1) * 2);
    this.#instances(this.#shapes, frame.shapes, 4);
  }

  /** Frees the graphics card. Browsers only have a few contexts for all pages together. */
  close(): void {
    this.#gl.getExtension('WEBGL_lose_context')?.loseContext();
  }

  #weave({ cloths, parts }: Frame, width: number, height: number): void {
    const gl = this.#gl;
    gl.bindTexture(gl.TEXTURE_2D, this.#woven);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.#loom);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.#woven, 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (cloths.length) {
      const rows = Math.ceil(parts.length / 4 / PARTS_WIDTH);
      const data = new Float32Array(rows * PARTS_WIDTH * 4);
      data.set(parts.data.subarray(0, parts.length));
      gl.bindTexture(gl.TEXTURE_2D, this.#parts);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, PARTS_WIDTH, rows, 0, gl.RGBA, gl.FLOAT, data);
      gl.blendFunc(gl.ONE, gl.ONE);
      this.#instances(this.#cloth, cloths, 4);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  #light({ lights, lightCount }: Frame, { ink, request, reply, opacity }: ClothStyle): void {
    const gl = this.#gl;
    const program = this.#shine;
    gl.useProgram(program.program);
    gl.bindTexture(gl.TEXTURE_2D, this.#woven);
    gl.uniform4fv(this.#uniform(program, 'u_lights'), lights);
    gl.uniform1i(this.#uniform(program, 'u_count'), lightCount);
    gl.uniform3f(this.#uniform(program, 'u_ink'), ink[0], ink[1], ink[2]);
    gl.uniform3f(this.#uniform(program, 'u_request'), request[0], request[1], request[2]);
    gl.uniform3f(this.#uniform(program, 'u_reply'), reply[0], reply[1], reply[2]);
    gl.uniform3f(this.#uniform(program, 'u_opacity'), ...opacity);
    gl.bindVertexArray(program.array);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  #instances({ program, array, buffer, stride }: Program, batch: Batch, vertices: number): void {
    if (!batch.length) return;
    const gl = this.#gl;
    gl.useProgram(program);
    gl.bindVertexArray(array);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, batch.data.subarray(0, batch.length), gl.DYNAMIC_DRAW);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, vertices, batch.length / stride);
  }

  #uniform({ program, places }: Program, name: string): WebGLUniformLocation | null {
    let place = places.get(name);
    if (place === undefined) places.set(name, (place = this.#gl.getUniformLocation(program, name)));
    return place;
  }

  #texture(): WebGLTexture {
    const gl = this.#gl;
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, name, gl.NEAREST);
    return texture;
  }

  /** `sizes` are the numbers of each attribute of an instance, in the order of their locations. */
  #program({ vertex, fragment }: { vertex: string; fragment: string }, sizes: number[]): Program {
    const gl = this.#gl;
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(shader) ?? 'A shader does not compile');
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(program) ?? 'A program does not link');
    const [array, buffer] = [gl.createVertexArray(), gl.createBuffer()];
    const stride = sizes.reduce((sum, size) => sum + size, 0);
    gl.bindVertexArray(array);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    sizes.reduce((offset, size, location) => {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride * 4, offset * 4);
      gl.vertexAttribDivisor(location, 1);
      return offset + size;
    }, 0);
    gl.bindVertexArray(null);
    return { program, array, buffer, stride, places: new Map() };
  }
}
