const units = { B: 1, kB: 1000, MB: 1000 ** 2, GB: 1000 ** 3, TB: 1000 ** 4 };

export function dockerHistorySize(text) {
  const match = /^(\d+(?:\.\d+)?)(B|kB|MB|GB|TB)$/.exec(text);
  if (!match) throw new Error(`Unsupported Docker history size: ${text}`);
  return Math.ceil(Number(match[1]) * units[match[2]] * 1.05);
}

export function instaboxDiskBytes(worlds) {
  return (2 + 0.5 * worlds) * 1024 ** 3;
}

export function imageLoadHeadroom(layers, history, existingImages) {
  if (!Array.isArray(layers) || !layers.length || !Array.isArray(history)) throw new Error('Missing image layer metadata.');
  const sizes = history.filter(entry => entry.Size !== '0B').map(entry => dockerHistorySize(entry.Size)).reverse();
  if (sizes.length !== layers.length) throw new Error('Docker image history does not match its layers; cannot estimate safe disk use.');
  const shared = Math.max(0, ...existingImages.map(existing => {
    let count = 0;
    while (count < layers.length && layers[count] === existing[count]) count++;
    return count;
  }));
  const missingBytes = sizes.slice(shared).reduce((sum, size) => sum + size, 0);
  return instaboxDiskBytes(3) + Math.ceil(missingBytes * 2.2);
}
