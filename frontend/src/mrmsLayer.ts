import type { CustomLayerInterface, Map as RadarMap } from "maplibre-gl";
import { colorTable, grid, type Palette, type Scan } from "./mrms";

export const mrmsLayer = "mrms-radar";
const mercatorY = (lat: number) => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2;
const vertex = `
  attribute vec2 corner;
  uniform mat4 matrix;
  uniform float wrap;
  varying highp vec2 position;
  void main() {
    float x = mix(${(grid.west + 180) / 360}, ${(grid.east + 180) / 360}, corner.x);
    float y = mix(${mercatorY(grid.north)}, ${mercatorY(grid.south)}, corner.y);
    position = vec2(corner.x, y);
    gl_Position = matrix * vec4(x + wrap, y, 0.0, 1.0);
  }`;

// Four adjacent west-to-east samples per RGBA texel. A single 1750 x 3500
// texture fits a 4096 limit and accepts the unmodified byte array. Invert
// Mercator per fragment because MRMS rows are equally spaced in latitude.
const fragment = `
  precision highp float;
  varying highp vec2 position;
  uniform sampler2D samples;
  uniform sampler2D colors;
  void main() {
    float lat = degrees(2.0 * atan(exp((0.5 - position.y) * 6.28318530718))) - 90.0;
    float x = clamp(floor(position.x * ${grid.width}.0), 0.0, ${grid.width - 1}.0);
    float y = clamp(floor((${grid.north}.0 - lat) * 100.0), 0.0, ${grid.height - 1}.0);
    vec2 uv = (vec2(floor(x * 0.25), y) + 0.5) / vec2(${grid.width / 4}.0, ${grid.height}.0);
    vec4 values = texture2D(samples, uv);
    float i = mod(x, 4.0);
    float code = i < 1.0 ? values.r : i < 2.0 ? values.g : i < 3.0 ? values.b : values.a;
    vec4 color = texture2D(colors, vec2((code * 255.0 + 0.5) / 256.0, 0.5));
    gl_FragColor = vec4(color.rgb * color.a, color.a);
  }`;

function resources(gl: WebGLRenderingContext) {
  if (gl.getParameter(gl.MAX_TEXTURE_SIZE) < grid.height) throw new Error("MRMS exceeds texture size");
  const program = gl.createProgram();
  const quad = gl.createBuffer();
  const samples = gl.createTexture();
  const colors = gl.createTexture();
  function dispose() {
    gl.deleteTexture(colors);
    gl.deleteTexture(samples);
    gl.deleteBuffer(quad);
    gl.deleteProgram(program);
  }
  try {
    if (!program || !quad || !samples || !colors) throw new Error("Cannot allocate MRMS layer");
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error("Cannot allocate MRMS shader");
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || "MRMS shader error");
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, "samples"), 0);
    gl.uniform1i(gl.getUniformLocation(program, "colors"), 1);
    for (const texture of [samples, colors]) {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    }
    return {
      dispose, program, quad, samples, colors, stamp: 0, palette: "" as string,
      corner: gl.getAttribLocation(program, "corner"),
      matrix: gl.getUniformLocation(program, "matrix"),
      wrap: gl.getUniformLocation(program, "wrap"),
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function createMrmsLayer(map: RadarMap, scan: Scan, palette: Palette, failed: () => void) {
  let gpu: ReturnType<typeof resources> | undefined;
  const restored = () => { gpu = undefined; };
  const layer: CustomLayerInterface = {
    id: mrmsLayer,
    type: "custom",
    renderingMode: "2d",
    onAdd() { map.on("webglcontextrestored", restored); },
    onRemove() {
      map.off("webglcontextrestored", restored);
      gpu?.dispose();
      gpu = undefined;
    },
    render(gl, matrix) {
      if (gl.isContextLost()) return;
      try {
        gpu ??= resources(gl);
        gl.useProgram(gpu.program);
        gl.uniformMatrix4fv(gpu.matrix, false, matrix as Float32Array);
        gl.uniform1f(gpu.wrap, Math.round((map.getCenter().lng + 95) / 360));
        gl.bindBuffer(gl.ARRAY_BUFFER, gpu.quad);
        gl.enableVertexAttribArray(gpu.corner);
        gl.vertexAttribPointer(gpu.corner, 2, gl.FLOAT, false, 0, 0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, gpu.samples);
        if (gpu.stamp !== scan.stamp) {
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
          if (gpu.stamp) {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, grid.width / 4, grid.height, gl.RGBA, gl.UNSIGNED_BYTE, scan.bytes);
          } else {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, grid.width / 4, grid.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, scan.bytes);
          }
          if (gl.getError() !== gl.NO_ERROR) throw new Error("MRMS texture upload failed");
          gpu.stamp = scan.stamp;
        }
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, gpu.colors);
        if (gpu.palette !== palette) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, colorTable(palette));
          gpu.palette = palette;
        }
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } catch (error) {
        if (!gl.isContextLost()) {
          console.warn("MRMS rendering failed", error);
          failed();
        }
      }
    },
  };
  return {
    layer,
    update(next: Scan, colors: Palette) {
      scan = next;
      palette = colors;
      map.triggerRepaint();
    },
  };
}
