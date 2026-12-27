import type { Image } from '../../core/png.js';

/** The upper half of a character, which takes the first colour. The rest takes that of the background. */
const HALF = '\u2580';

/**
 * Draws an image with two pixels per character, one above the other: they are then about as high as wide. The terminal
 * must have every colour.
 */
export function drawImage(image: Image, columns: number, rows: number): string[] {
  const scale = Math.min(1, columns / image.width, (rows * 2) / image.height);
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const colourAt = averages(image, width, height);
  const lines: string[] = [];
  for (let y = 0; y < height; y += 2) {
    let line = '';
    let [previousAbove, previousBelow] = ['', ''];
    for (let x = 0; x < width; x++) {
      const above = `\u001b[38;2;${colourAt(x, y)}m`;
      const below = y + 1 < height ? `\u001b[48;2;${colourAt(x, y + 1)}m` : '';
      line += (above === previousAbove ? '' : above) + (below === previousBelow ? '' : below) + HALF;
      [previousAbove, previousBelow] = [above, below];
    }
    lines.push(`${line}\u001b[39;49m`);
  }
  return lines;
}

/** Gives the average colour of each part of the image, once cut into this many columns and rows. */
function averages({ width, height, rgba }: Image, columns: number, rows: number): (x: number, y: number) => string {
  const edge = (index: number, count: number, size: number) => Math.floor((index * size) / count);
  return (x, y) => {
    const sums = [0, 0, 0];
    let count = 0;
    for (let row = edge(y, rows, height); row < edge(y + 1, rows, height); row++) {
      for (let column = edge(x, columns, width); column < edge(x + 1, columns, width); column++) {
        const at = (row * width + column) * 4;
        const alpha = rgba[at + 3]! / 255;
        // A browser paints white behind the pages.
        for (const i of [0, 1, 2]) sums[i]! += rgba[at + i]! * alpha + 255 * (1 - alpha);
        count++;
      }
    }
    return sums.map((sum) => Math.round(sum / count)).join(';');
  };
}
