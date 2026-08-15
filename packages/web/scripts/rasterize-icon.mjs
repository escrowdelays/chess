/**
 * Renders `public/icon.svg` into `public/icon-<size>.png`.
 *
 * A wallet has to be handed a PNG — the TON Connect manifest spec forbids SVG and asks for a
 * square around 200px — so one of the two files is generated, and this is how, rather than by hand
 * in an editor nobody has. It exists because the obvious tools were not available or not correct:
 * ImageMagick and rsvg are not installed, and both browsers on this machine rasterised the SVG
 * with the lower half of the drawing missing.
 *
 * It understands only the shapes the icon is drawn with — rect, circle, polygon — and only flat
 * fills. That is the point: the icon is read at 40px in a wallet list, so it is made of shapes
 * that survive there, and a renderer for those fits in one file with no dependencies.
 *
 * The output is opaque on purpose. An icon with an alpha channel is shown by wallets over
 * whatever background they have, and a transparent PNG flattened by an image editor arrives with
 * the editor's grey chequerboard baked into its pixels — which is what the placeholder logo in the
 * site repository turned out to be.
 *
 *   node scripts/rasterize-icon.mjs [size]
 */

import { deflateSync } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SIZE = Number(process.argv[2] ?? 200);
if (!Number.isInteger(SIZE) || SIZE < 16) throw new Error(`Not a usable icon size: ${process.argv[2]}`);
/** Sub-samples per axis. Sixteen samples a pixel is enough for one circle and one diagonal. */
const SAMPLES = 4;

const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, '..', 'public', 'icon.svg');
const target = join(here, '..', 'public', `icon-${SIZE}.png`);

const svg = readFileSync(source, 'utf8');

const viewBox = /viewBox="([\d.\s-]+)"/.exec(svg);
if (!viewBox) throw new Error(`No viewBox in ${source}`);
const [, , , viewWidth, viewHeight] = [null, ...viewBox[1].trim().split(/\s+/).map(Number)];
if (viewWidth !== viewHeight) throw new Error('The icon has to be square');

const attribute = (tag, name) => {
    const found = new RegExp(`${name}="([^"]+)"`).exec(tag);
    return found ? found[1] : null;
};
const number = (tag, name, fallback = 0) => {
    const raw = attribute(tag, name);
    return raw === null ? fallback : Number(raw);
};

/** Shapes in document order: later ones paint over earlier ones. */
const shapes = [];
for (const [tag] of svg.matchAll(/<(?:rect|circle|polygon)\b[^>]*>/g)) {
    const fill = attribute(tag, 'fill');
    if (!fill) throw new Error(`A shape without a fill: ${tag}`);
    const colour = parseColour(fill);

    if (tag.startsWith('<rect')) {
        const x = number(tag, 'x');
        const y = number(tag, 'y');
        shapes.push({ colour, hit: rectangleHit(x, y, x + number(tag, 'width'), y + number(tag, 'height')) });
    } else if (tag.startsWith('<circle')) {
        const cx = number(tag, 'cx');
        const cy = number(tag, 'cy');
        const r = number(tag, 'r');
        shapes.push({ colour, hit: (x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r });
    } else {
        const points = attribute(tag, 'points')
            .trim()
            .split(/\s+/)
            .map((pair) => pair.split(',').map(Number));
        shapes.push({ colour, hit: polygonHit(points) });
    }
}
if (shapes.length === 0) throw new Error(`No shapes found in ${source}`);

function parseColour(value) {
    const hex = /^#([0-9a-fA-F]{6})$/.exec(value);
    if (!hex) throw new Error(`Only six-digit hex fills are supported, got ${value}`);
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rectangleHit(x0, y0, x1, y1) {
    return (x, y) => x >= x0 && x < x1 && y >= y0 && y < y1;
}

function polygonHit(points) {
    return (x, y) => {
        let inside = false;
        for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
            const [xi, yi] = points[i];
            const [xj, yj] = points[j];
            if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
        }
        return inside;
    };
}

const scale = viewWidth / SIZE;
const pixels = Buffer.alloc(SIZE * SIZE * 3);

for (let py = 0; py < SIZE; py++) {
    for (let px = 0; px < SIZE; px++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let sy = 0; sy < SAMPLES; sy++) {
            for (let sx = 0; sx < SAMPLES; sx++) {
                const x = (px + (sx + 0.5) / SAMPLES) * scale;
                const y = (py + (sy + 0.5) / SAMPLES) * scale;
                const colour = topmost(x, y);
                r += colour[0];
                g += colour[1];
                b += colour[2];
            }
        }
        const total = SAMPLES * SAMPLES;
        const at = (py * SIZE + px) * 3;
        pixels[at] = Math.round(r / total);
        pixels[at + 1] = Math.round(g / total);
        pixels[at + 2] = Math.round(b / total);
    }
}

function topmost(x, y) {
    for (let i = shapes.length - 1; i >= 0; i--) {
        if (shapes[i].hit(x, y)) return shapes[i].colour;
    }
    // Outside every shape. The icon's own background rect covers the square, so this is only
    // reached if it stops doing so — better a visible hole than a silent transparent edge.
    return [255, 0, 255];
}

writeFileSync(target, png(SIZE, SIZE, pixels));
console.log(`${target}: ${SIZE}×${SIZE}, ${shapes.length} shapes`);

function png(width, height, rgb) {
    const raw = Buffer.alloc(height * (width * 3 + 1));
    for (let y = 0; y < height; y++) {
        raw[y * (width * 3 + 1)] = 0; // filter: none
        rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
    }

    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8; // bit depth
    header[9] = 2; // colour type: truecolour
    header[10] = 0; // deflate
    header[11] = 0; // adaptive filtering
    header[12] = 0; // no interlace

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

function chunk(type, body) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length, 0);
    const typed = Buffer.concat([Buffer.from(type, 'ascii'), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed), 0);
    return Buffer.concat([length, typed, crc]);
}

function crc32(buffer) {
    let c = 0xffffffff;
    for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}
