import { defineApp } from "convex/server";
import { v } from "convex/values";
import counter from "./counter/convex.config";

const app = defineApp({ env: { SHARED: v.string(), MAYBE: v.optional(v.string()) } });
app.use(counter, { name: "first", httpPrefix: "/one/", env: { MODE: "literal", FROM_APP: app.env.SHARED } });
app.use(counter, { name: "second", httpPrefix: "/two/", env: { MODE: "other", EXTRA: app.env.MAYBE } });
export default app;
