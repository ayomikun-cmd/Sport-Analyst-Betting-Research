/* Sport Analyst — turning a slip screenshot into pieces the reader can see clearly */

export const PICTURE_LIMITS = {
  files: 4,
  pieces: 8,
  width: 1000,
  // The reader shrinks a tall picture until its text is too small, so a long
  // screenshot is sent in pieces about as tall as a phone screen.
  height: 1300,
  // More than one selection tall, so each is whole on at least one piece.
  overlap: 260,
};

/** Where to cut a picture: [{ top, height }] in the picture's own pixels. */
export function picturePieces(width, height, limits = PICTURE_LIMITS) {
  const scale = Math.min(1, limits.width / width);
  const tall = Math.round(limits.height / scale);
  const step = tall - Math.round(limits.overlap / scale);
  const pieces = [];
  for (let top = 0; ; top += step) {
    pieces.push({ top, height: Math.min(tall, height - top) });
    if (top + tall >= height) return pieces;
  }
}

/** The chosen pictures as JPEG pieces, in order. */
export async function cutPictures(files, limits = PICTURE_LIMITS) {
  const out = [];
  for (const file of files.slice(0, limits.files)) {
    const picture = await createImageBitmap(file).catch(() => {
      throw new Error(`${file.name || 'That file'} is not a picture this browser can open.`);
    });
    const scale = Math.min(1, limits.width / picture.width);
    for (const { top, height } of picturePieces(picture.width, picture.height, limits)) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(picture.width * scale);
      canvas.height = Math.round(height * scale);
      canvas.getContext('2d').drawImage(picture, 0, top, picture.width, height, 0, 0, canvas.width, canvas.height);
      out.push(canvas.toDataURL('image/jpeg', 0.85));
    }
    picture.close();
  }
  if (out.length > limits.pieces) throw new Error('That is too long to read at once. Send it in smaller screenshots.');
  return out;
}

const key = (leg) =>
  [leg.home, leg.away, leg.selection]
    .map((value) =>
      String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ''),
    )
    .join('|');

/** Joins what each piece showed. Pieces overlap, so a pick can come twice. */
export function joinPieces(parts) {
  const legs = [];
  const seen = new Map();
  for (const leg of parts.flatMap((part) => part.legs || [])) {
    const before = seen.get(key(leg));
    if (!before) {
      seen.set(key(leg), leg);
      legs.push(leg);
    } else {
      for (const field of ['market', 'odds', 'kickoff']) before[field] ||= leg[field];
    }
  }
  const last = (field) =>
    parts
      .map((part) => part[field])
      .filter(Boolean)
      .at(-1) || null;
  return { legs, total: last('total'), count: last('count') };
}

/** Whether every pick was read, judged by what the slip itself prints. */
export function readingCheck({ legs, total, count }) {
  const made = legs.every((leg) => leg.odds > 1) ? legs.reduce((sum, leg) => sum * leg.odds, 1) : null;
  if (total && made && Math.abs(made / total - 1) <= 0.03) {
    return { sure: true, text: `All ${legs.length} picks were read: their odds multiply to the total on your slip.` };
  }
  if (count && count !== legs.length) {
    return { sure: false, text: `Your slip says ${count} picks, but ${legs.length} were read. Some may be missing.` };
  }
  if (total && made) {
    return {
      sure: false,
      text: `The picks read multiply to ${made.toFixed(2)}, but your slip says ${total}. One may be missing or misread.`,
    };
  }
  return { sure: false, text: `${legs.length} picks were read. Check each one against your slip.` };
}
