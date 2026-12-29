let segmenter: Intl.Segmenter | undefined;

/** What looks like one character can be made of several. */
export function charactersOf(text: string): Intl.Segments {
  // The first one takes a while to create, and few texts need it.
  segmenter ??= new Intl.Segmenter();
  return segmenter.segment(text);
}

/** How many characters a text has for the one who reads it, such as one for an emoji. */
export function lengthOf(text: string): number {
  if (/^[\n -~]*$/.test(text)) return text.length;
  let length = 0;
  for (const _ of charactersOf(text)) length++;
  return length;
}
