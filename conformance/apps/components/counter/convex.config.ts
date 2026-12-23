import { defineComponent } from "convex/server";
import { v } from "convex/values";
import inner from "./inner/convex.config";

const component = defineComponent("counter", { env: { MODE: v.union(v.literal("literal"), v.literal("other")), FROM_APP: v.optional(v.string()), EXTRA: v.optional(v.string()) } });
component.use(inner, { httpPrefix: "/deep/", env: { OUTER: component.env.MODE } });
export default component;
