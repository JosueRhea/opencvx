// Another module, for `finish.ts` to load.
import { internalQuery } from "./_generated/server";
export const constant = 1;
export const far = internalQuery({ args: {}, handler: async () => process.env.FINISH_FAR ?? null });
