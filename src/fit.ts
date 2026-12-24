// What a text file can hold: the page asks before it sends a change, and the host before it takes one.

/** The largest file, in bytes: what every change is held to. */
export const LIMIT = 8 << 20;
/** What no text file holds: NUL, and half a character. */
export const UNFIT = /[\0\p{Cs}]/gu;

/** How many bytes a file takes for `text`. */
export const bytes = (text: string) => new TextEncoder().encode(text).length;

/** Why a file can't hold `text` as it is, to go on with after "can't be saved in this file:"; nothing when it can. */
export function unfit(text: string) {
  if (text.search(UNFIT) >= 0) return "it has a character that a text file can't hold";
  if (text.length > LIMIT || bytes(text) > LIMIT) return `it would be larger than ${LIMIT >> 20} MB`;
}
