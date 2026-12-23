// Shared by functions of both runtimes.
export function helper(n: number): number {
  return n * 2 + 2;
}
export const explode = (): never => {
  throw new TypeError("from the helper");
};
