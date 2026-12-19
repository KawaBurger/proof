import { buffer } from 'node:stream/consumers';
import sharp from 'sharp';

sharp.cache(false);
sharp.concurrency(1);
sharp.block({ operation: ['VipsForeignLoad'] });
sharp.unblock({ operation: ['VipsForeignLoadPngBuffer', 'VipsForeignLoadJpegBuffer', 'VipsForeignLoadWebpBuffer'] });
// V8's heap limit excludes native decoder allocations.
setInterval(() => {
  if (process.memoryUsage.rss() > 256 * 1024 * 1024) process.exit(1);
}, 25).unref();

const source = await buffer(process.stdin);
const options = { failOn: 'warning', limitInputPixels: 10_000_000 } as const;
const { format, width, height, pages } = await sharp(source, options).metadata();
const long = Math.max(width, height);
if (!['jpeg', 'png', 'webp'].includes(format) || (pages ?? 1) !== 1 ||
    long > 6000 || long > 10 * Math.min(width, height)) process.exit(1);

// Each attempt starts from the original. Rotate before stripping EXIF, and
// preserve alpha. No input metadata is copied into the new file.
for (const [edge, quality] of [[1600, 90], [1600, 76], [1152, 72], [768, 65], [448, 60]]) {
  const { data, info } = await sharp(source, options)
    .autoOrient()
    .resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality })
    .toBuffer({ resolveWithObject: true });
  if (data.length > Number(process.argv[2])) continue;
  const dimensions = Buffer.alloc(4);
  dimensions.writeUInt16BE(info.width, 0);
  dimensions.writeUInt16BE(info.height, 2);
  process.stdout.write(dimensions);
  process.stdout.write(data);
  break;
}
