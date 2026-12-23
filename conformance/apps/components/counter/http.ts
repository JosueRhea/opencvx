import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
const http = httpRouter();
http.route({ path: "/ping", method: "GET", handler: httpAction(async (_, req) => new Response(`${process.env.MODE} ${new URL(req.url).pathname}`)) });
export default http;
