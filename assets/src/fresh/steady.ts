// Whether two values of plain data, such as a row's props, say the same. Every read of the ledger builds the board
// anew; a row memoized with this is drawn again only when something it shows changed.
export function same(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || !left || !right || Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.hasOwn(right, key) && same(left[key as keyof typeof left], right[key as keyof typeof right]));
}
