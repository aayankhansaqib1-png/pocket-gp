/**
 * Zero-dependency PWA icon generator for Pocket GP.
 * Reads public/logo.png (if present) and generates:
 *   - public/icon-192.png          (192x192, #0f172a background, 12% padding)
 *   - public/icon-512.png          (512x512, #0f172a background, 12% padding)
 *   - public/icon-maskable-512.png (512x512, #0f172a background, 20% outer safe-zone padding)
 *   - public/apple-touch-icon.png  (180x180, opaque #0f172a background, 12% padding)
 *
 * If public/logo.png is missing, generates a crisp built-in vector open-wheel Formula car emblem
 * (and writes public/logo.png so Lobby /logo.png never 404s; overwrite public/logo.png anytime
 * and re-run `npm run icons` or `npm run build` to regenerate all PWA icons from your custom logo).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const LOGO_PATH = path.join(PUBLIC_DIR, 'logo.png');

// Brand slate-navy background (#0f172a)
const BG_R = 15;
const BG_G = 23;
const BG_B = 42;

// ---------------- CRC32 & PNG ENCODER ----------------
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------- PNG DECODER (8-bit RGB/RGBA/Gray/Indexed) ----------------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePNG(buf) {
  if (buf.length < 24 || buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) {
    throw new Error('Not a valid PNG signature');
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette = null;
  let trns = null;
  const idatChunks = [];

  let offset = 8;
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8 || data[12] !== 0) {
        throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, interlace=${data[12]})`);
      }
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  const bppMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  if (!bpp) throw new Error(`Unsupported PNG colorType=${colorType}`);

  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const scanline = width * bpp;
  const recon = new Uint8Array(width * height * bpp);

  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (scanline + 1)];
    const srcOff = y * (scanline + 1) + 1;
    const dstOff = y * scanline;
    for (let x = 0; x < scanline; x++) {
      const rawByte = inflated[srcOff + x];
      const a = x >= bpp ? recon[dstOff + x - bpp] : 0;
      const b = y > 0 ? recon[dstOff - scanline + x] : 0;
      const c = x >= bpp && y > 0 ? recon[dstOff - scanline + x - bpp] : 0;
      let val = rawByte;
      if (filter === 1) val = (rawByte + a) & 0xff;
      else if (filter === 2) val = (rawByte + b) & 0xff;
      else if (filter === 3) val = (rawByte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (rawByte + paeth(a, b, c)) & 0xff;
      recon[dstOff + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    if (colorType === 6) {
      rgba[o] = recon[o];
      rgba[o + 1] = recon[o + 1];
      rgba[o + 2] = recon[o + 2];
      rgba[o + 3] = recon[o + 3];
    } else if (colorType === 2) {
      rgba[o] = recon[i * 3];
      rgba[o + 1] = recon[i * 3 + 1];
      rgba[o + 2] = recon[i * 3 + 2];
      rgba[o + 3] = 255;
    } else if (colorType === 0) {
      const g = recon[i];
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = 255;
    } else if (colorType === 4) {
      const g = recon[i * 2];
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = recon[i * 2 + 1];
    } else if (colorType === 3 && palette) {
      const idx = recon[i];
      rgba[o] = palette[idx * 3] ?? 0;
      rgba[o + 1] = palette[idx * 3 + 1] ?? 0;
      rgba[o + 2] = palette[idx * 3 + 2] ?? 0;
      rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------- BUILT-IN VECTOR FORMULA CAR EMBLEM (FALLBACK) ----------------
function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const dx = Math.abs(px - cx) - hw + r;
  const dy = Math.abs(py - cy) - hh + r;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r;
}

function sampleEmblemPixel(nx, ny) {
  // Normalized coords in [-1, 1] x [-1, 1], -Y is up (car pointing UP)
  const r = Math.hypot(nx, ny);
  if (r > 0.96) return [0, 0, 0, 0];

  // Rich slate-navy medallion with subtle racing ring
  let col = [15, 23, 42, 255];
  if (r > 0.87) {
    // Royal blue + cyan gradient ring
    const t = Math.max(0, Math.min(1, (-ny + 1) * 0.5));
    col = [14 + t * 42, 95 + t * 94, 216 + t * 32, 255];
  } else if (r > 0.82) {
    col = [241, 245, 249, 255];
  } else {
    const glow = Math.max(0, 1 - r / 0.82);
    col = [15 + glow * 16, 23 + glow * 32, 42 + glow * 54, 255];
  }

  // Subtle checkered racing stripe accent in lower background
  if (r < 0.81 && ny > 0.44 && ny < 0.62 && Math.abs(nx) < 0.65) {
    const cx = Math.floor((nx + 1) * 8);
    const cy = Math.floor((ny + 1) * 8);
    if ((cx + cy) % 2 === 0) {
      col = [col[0] + 18, col[1] + 24, col[2] + 34, 255];
    }
  }

  const ax = Math.abs(nx);

  // 4 Open-wheel slick tires (dark rubber + gold sidewall accent)
  const frontTire = sdRoundRect(ax, ny, 0.34, -0.34, 0.115, 0.14, 0.04);
  const rearTire = sdRoundRect(ax, ny, 0.37, 0.32, 0.13, 0.16, 0.045);
  if (frontTire < 0 || rearTire < 0) {
    const isOuter = (frontTire < 0 && ax > 0.41) || (rearTire < 0 && ax > 0.45);
    col = isOuter ? [245, 185, 20, 255] : [30, 36, 48, 255];
  }

  // Front wing + white endplates
  if (sdRoundRect(ax, ny, 0.0, -0.60, 0.40, 0.065, 0.025) < 0) {
    col = ax > 0.35 ? [241, 245, 249, 255] : [14, 95, 216, 255];
  }

  // Rear wing + white endplates
  if (sdRoundRect(ax, ny, 0.0, 0.57, 0.42, 0.085, 0.025) < 0) {
    col = ax > 0.36 ? [241, 245, 249, 255] : [14, 95, 216, 255];
  }

  // Sidepods (sculpted royal blue + cyan highlight)
  if (sdRoundRect(ax, ny, 0.18, 0.06, 0.11, 0.23, 0.06) < 0) {
    col = [14, 95, 216, 255];
  }

  // Tapered Formula nosecone + monocoque chassis
  const noseHalfW = Math.max(0.055, 0.165 - Math.max(0, -ny - 0.05) * 0.17);
  if (ny > -0.66 && ny < 0.48 && ax < noseHalfW) {
    col = ax < noseHalfW * 0.34 ? [244, 247, 251, 255] : [37, 122, 238, 255];
  }

  // Cockpit opening
  if (sdRoundRect(ax, ny, 0.0, 0.04, 0.095, 0.14, 0.06) < 0) {
    col = [18, 24, 38, 255];
  }

  // Driver Helmet (pearl white + dark visor + royal blue racing stripe!)
  const helm = sdCircle(nx, ny, 0.0, 0.07, 0.082);
  if (helm < 0) {
    if (ny < 0.04 && ax < 0.068) {
      col = [12, 20, 36, 255]; // glossy visor
    } else if (ax < 0.024) {
      col = [14, 95, 216, 255]; // top stripe
    } else {
      col = [248, 250, 252, 255]; // pearl white shell
    }
  }

  return col;
}

function generateFallbackEmblem(size = 512) {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // 2x2 supersampling for razor-sharp anti-aliased edges
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < 2; sy++) {
        for (let sx = 0; sx < 2; sx++) {
          const nx = ((x + (sx + 0.5) * 0.5) / size) * 2 - 1;
          const ny = ((y + (sy + 0.5) * 0.5) / size) * 2 - 1;
          const p = sampleEmblemPixel(nx, ny);
          const pa = p[3] / 255;
          r += p[0] * pa;
          g += p[1] * pa;
          b += p[2] * pa;
          a += p[3];
        }
      }
      const idx = (y * size + x) * 4;
      const avgA = a / 4;
      if (avgA > 0.5) {
        const inv = 255 / avgA;
        rgba[idx] = Math.min(255, Math.round((r / 4) * inv));
        rgba[idx + 1] = Math.min(255, Math.round((g / 4) * inv));
        rgba[idx + 2] = Math.min(255, Math.round((b / 4) * inv));
        rgba[idx + 3] = Math.min(255, Math.round(avgA));
      }
    }
  }
  return { width: size, height: size, rgba };
}

// ---------------- COMPOSITE RESIZE ONTO OPAQUE #0f172a ICON ----------------
function compositeIcon(src, outSize, padFraction) {
  const rgba = new Uint8Array(outSize * outSize * 4);
  // Fill opaque slate-navy background (#0f172a) so iOS/Android never show black corners
  for (let i = 0; i < outSize * outSize; i++) {
    const o = i * 4;
    rgba[o] = BG_R;
    rgba[o + 1] = BG_G;
    rgba[o + 2] = BG_B;
    rgba[o + 3] = 255;
  }

  const maxInner = outSize * (1 - padFraction * 2);
  const scale = Math.min(maxInner / src.width, maxInner / src.height);
  const drawW = src.width * scale;
  const drawH = src.height * scale;
  const offX = (outSize - drawW) * 0.5;
  const offY = (outSize - drawH) * 0.5;

  for (let y = 0; y < outSize; y++) {
    const fy = (y + 0.5 - offY) / scale - 0.5;
    if (fy < -0.5 || fy > src.height - 0.5) continue;
    const y0 = Math.max(0, Math.min(src.height - 1, Math.floor(fy)));
    const y1 = Math.max(0, Math.min(src.height - 1, y0 + 1));
    const ty = Math.max(0, Math.min(1, fy - y0));

    for (let x = 0; x < outSize; x++) {
      const fx = (x + 0.5 - offX) / scale - 0.5;
      if (fx < -0.5 || fx > src.width - 0.5) continue;
      const x0 = Math.max(0, Math.min(src.width - 1, Math.floor(fx)));
      const x1 = Math.max(0, Math.min(src.width - 1, x0 + 1));
      const tx = Math.max(0, Math.min(1, fx - x0));

      const i00 = (y0 * src.width + x0) * 4;
      const i10 = (y0 * src.width + x1) * 4;
      const i01 = (y1 * src.width + x0) * 4;
      const i11 = (y1 * src.width + x1) * 4;

      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;

      const sr = src.rgba[i00] * w00 + src.rgba[i10] * w10 + src.rgba[i01] * w01 + src.rgba[i11] * w11;
      const sg = src.rgba[i00 + 1] * w00 + src.rgba[i10 + 1] * w10 + src.rgba[i01 + 1] * w01 + src.rgba[i11 + 1] * w11;
      const sb = src.rgba[i00 + 2] * w00 + src.rgba[i10 + 2] * w10 + src.rgba[i01 + 2] * w01 + src.rgba[i11 + 2] * w11;
      const sa = (src.rgba[i00 + 3] * w00 + src.rgba[i10 + 3] * w10 + src.rgba[i01 + 3] * w01 + src.rgba[i11 + 3] * w11) / 255;

      const dst = (y * outSize + x) * 4;
      rgba[dst] = Math.round(sr * sa + BG_R * (1 - sa));
      rgba[dst + 1] = Math.round(sg * sa + BG_G * (1 - sa));
      rgba[dst + 2] = Math.round(sb * sa + BG_B * (1 - sa));
      rgba[dst + 3] = 255;
    }
  }
  return rgba;
}

function main() {
  fs.mkdirSync(PUBLIC_DIR, { recursive: true });
  let source;

  if (fs.existsSync(LOGO_PATH)) {
    try {
      source = decodePNG(fs.readFileSync(LOGO_PATH));
      console.log(`[Pocket GP Icons] Using public/logo.png (${source.width}x${source.height})`);
    } catch (err) {
      console.warn(`[Pocket GP Icons] Could not decode public/logo.png (${err.message}); using built-in emblem.`);
      source = generateFallbackEmblem(512);
    }
  } else {
    console.log('[Pocket GP Icons] public/logo.png not found; generating built-in vector Formula emblem.');
    source = generateFallbackEmblem(512);
    fs.writeFileSync(LOGO_PATH, encodePNG(source.width, source.height, source.rgba));
  }

  const targets = [
    { file: 'icon-192.png', size: 192, pad: 0.10 },
    { file: 'icon-512.png', size: 512, pad: 0.10 },
    { file: 'icon-maskable-512.png', size: 512, pad: 0.20 }, // 20% safe-zone for Android adaptive icons
    { file: 'apple-touch-icon.png', size: 180, pad: 0.10 },  // Opaque #0f172a for iOS home screen
  ];

  for (const t of targets) {
    const outRgba = compositeIcon(source, t.size, t.pad);
    const outPath = path.join(PUBLIC_DIR, t.file);
    fs.writeFileSync(outPath, encodePNG(t.size, t.size, outRgba));
    console.log(`  Generated public/${t.file} (${t.size}x${t.size})`);
  }
}

main();
