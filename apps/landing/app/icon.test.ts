/**
 * Regression guard del favicon del landing: la pestaña del navegador debe
 * mostrar el icono de marca de Chatteo — cuadrado redondeado verde #065F46
 * con chat-square blanco — y no el cuadrado violeta del template upstream.
 *
 * `icon.png` es la convención de archivo estática de Next (se sirve como
 * `<link rel="icon" href="/icon?…" type="image/png" sizes="32x32"/>`).
 * Reemplaza a la route generada anterior (`icon.tsx` con ImageResponse),
 * cuyo prerender en build time descartaba el SVG inline y enviaba un
 * cuadrado vacío (verificado en tres artefactos de build: static export,
 * build local y deploy). Los bytes son el favicon oficial del app
 * (app.chatteo.co/icon, generado desde src/app/icon.tsx del repo raíz).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

const BRAND_GREEN: [number, number, number] = [6, 95, 70]; // #065F46
const TEMPLATE_PURPLE: [number, number, number] = [124, 58, 237]; // #7c3aed (viejo)

interface Png {
  width: number;
  height: number;
  /** RGBA sin filtrar, fila por fila */
  pixels: Buffer;
}

function decodePng(path: string): Png {
  const buf = readFileSync(path);
  expect([...buf.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const chunk = buf.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      colorType = chunk[9];
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(chunk));
    }
    pos += 12 + length;
  }
  expect(colorType).toBe(6); // RGBA

  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const rowLen = width * bpp;
  const pixels = Buffer.alloc(height * rowLen);
  let prev = Buffer.alloc(rowLen);
  let i = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[i++];
    const line = Buffer.from(raw.subarray(i, i + rowLen));
    i += rowLen;
    for (let x = 0; x < rowLen; x++) {
      const a = x >= bpp ? line[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let predictor = 0;
      if (filter === 1) predictor = a;
      else if (filter === 2) predictor = b;
      else if (filter === 3) predictor = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) {
        throw new Error(`filtro PNG desconocido: ${filter}`);
      }
      line[x] = (line[x] + predictor) & 255;
    }
    line.copy(pixels, y * rowLen);
    prev = line;
  }
  return { width, height, pixels };
}

describe('favicon del landing (app/icon.png)', () => {
  const icon = decodePng(fileURLToPath(new URL('./icon.png', import.meta.url)));
  const rgbAt = (x: number, y: number): [number, number, number] => {
    const offset = (y * icon.width + x) * 4;
    return [icon.pixels[offset], icon.pixels[offset + 1], icon.pixels[offset + 2]];
  };

  it('es un PNG RGBA válido de 32x32', () => {
    expect(icon.width).toBe(32);
    expect(icon.height).toBe(32);
  });

  it('pinta el verde de marca #065F46, no el violeta del template', () => {
    // Dentro del cuadrado redondeado pero fuera del glyph (el centro del
    // chat-square es fondo; la esquina superior está fuera del radio).
    expect(rgbAt(16, 2)).toEqual(BRAND_GREEN);
    expect(rgbAt(16, 16)).toEqual(BRAND_GREEN);

    let purplePixels = 0;
    for (let y = 0; y < icon.height; y++) {
      for (let x = 0; x < icon.width; x++) {
        const [r, g, b] = rgbAt(x, y);
        if (
          Math.abs(r - TEMPLATE_PURPLE[0]) < 30 &&
          Math.abs(g - TEMPLATE_PURPLE[1]) < 30 &&
          Math.abs(b - TEMPLATE_PURPLE[2]) < 30
        ) {
          purplePixels++;
        }
      }
    }
    expect(purplePixels).toBe(0);
  });

  it('dibuja el glyph de chat blanco (no es un cuadrado vacío)', () => {
    let whitePixels = 0;
    for (let y = 0; y < icon.height; y++) {
      for (let x = 0; x < icon.width; x++) {
        const offset = (y * icon.width + x) * 4;
        const [r, g, b, a] = [
          icon.pixels[offset],
          icon.pixels[offset + 1],
          icon.pixels[offset + 2],
          icon.pixels[offset + 3],
        ];
        if (a > 200 && r > 240 && g > 240 && b > 240) whitePixels++;
      }
    }
    // El stroke del glyph a 32px aporta ~56 px; un ícono renderizado sin el
    // SVG (el bug del prerender) aporta 0.
    expect(whitePixels).toBeGreaterThan(20);
  });
});