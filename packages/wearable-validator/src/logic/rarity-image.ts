/** The rarity image (image.png) the Builder draws from the thumbnail: telling whether it shows anything else. */
import { Rarity } from "@dcl/schemas";
import { manifest } from "../manifest/index.js";
import { decodePngSafe, pngToRgba } from "./images.js";

interface Rgba {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

// the Builder's canvas gradient ends at width / 1.75 from the centre (creators-website src/lib/media.ts); if it changes,
// no rarity image matches and nothing is signed
const GRADIENT_RADIUS = 1 / 1.75;

function decode(bytes: Uint8Array): Rgba | undefined {
  const png = decodePngSafe(bytes);
  const data = png && pngToRgba(png);
  return data && { width: png.width, height: png.height, data };
}

const channels = (hex: string): number[] => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));

/** The source samples one target pixel is drawn from along an axis, with their weights: an average when shrinking, linear when enlarging. */
function samples(target: number, targetSize: number, sourceSize: number): [number, number][] {
  if (sourceSize > targetSize) {
    const from = Math.floor((target * sourceSize) / targetSize);
    const to = Math.max(from + 1, Math.floor(((target + 1) * sourceSize) / targetSize));
    return Array.from({ length: to - from }, (_, i) => [from + i, 1 / (to - from)]);
  }
  const at = Math.min(sourceSize - 1, Math.max(0, ((target + 0.5) * sourceSize) / targetSize - 0.5));
  const low = Math.floor(at);
  return [[low, 1 - (at - low)], [Math.min(sourceSize - 1, low + 1), at - low]];
}

/**
 * Whether `image` is `thumbnail` drawn over its rarity's background, as far as pixels tell: averages allow for resampling
 * along edges, and the count of pixels far off catches thin strokes. A faint or tiny drawing still passes, so whoever
 * acts on this has to look at `image` too.
 */
export function showsOnlyThumbnail(image: Uint8Array, thumbnail: Uint8Array, rarity: string): boolean {
  if (!Rarity.validate(rarity)) return false;
  const actual = decode(image);
  const source = decode(thumbnail);
  if (!actual || !source) return false;
  const { gridCells, maxCellDifference, maxMeanDifference, maxPixelDifference, maxOutlierRatio } = manifest.rarityImage;
  const { width, height } = actual;
  if (width < gridCells || height < gridCells) return false;
  const [inner, outer] = Rarity.getGradient(rarity).map(channels);
  const columns = Array.from({ length: width }, (_, x) => samples(x, width, source.width));
  const sums = new Float64Array(gridCells * gridCells);
  const counts = new Uint32Array(gridCells * gridCells);
  let total = 0;
  let outliers = 0;
  for (let y = 0; y < height; y++) {
    const rows = samples(y, height, source.height);
    for (let x = 0; x < width; x++) {
      const drawn = [0, 0, 0];
      let alpha = 0;
      for (const [v, rowWeight] of rows) {
        for (const [u, columnWeight] of columns[x]) {
          const at = (v * source.width + u) * 4;
          const weight = (rowWeight * columnWeight * source.data[at + 3]) / 255;
          alpha += weight;
          for (let c = 0; c < 3; c++) drawn[c] += source.data[at + c] * weight;
        }
      }
      const distance = Math.min(1, Math.hypot((x + 0.5) / width - 0.5, (y + 0.5) / height - 0.5) / GRADIENT_RADIUS);
      const at = (y * width + x) * 4;
      let difference = 255 - actual.data[at + 3];
      for (let c = 0; c < 3; c++) {
        const background = inner[c] + (outer[c] - inner[c]) * distance;
        difference = Math.max(difference, Math.abs(actual.data[at + c] - (drawn[c] + background * (1 - alpha))));
      }
      const cell = Math.floor((y * gridCells) / height) * gridCells + Math.floor((x * gridCells) / width);
      sums[cell] += difference;
      counts[cell]++;
      total += difference;
      if (difference > maxPixelDifference) outliers++;
    }
  }
  return total / (width * height) <= maxMeanDifference && outliers / (width * height) <= maxOutlierRatio && sums.every((sum, cell) => sum / counts[cell] <= maxCellDifference);
}
