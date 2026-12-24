/// The module that runs `code`: an expression, some statements with a `return`, or a module that is whole already. `db` is there
/// without `ctx`, and a query that nobody has run yet gives its first documents. `cli/src/main.blood` does the same.
export function sourceOf(code: string) {
  const c = code.trim().replace(/[;\s]+$/, ""), before = 'import { query, internalQuery } from "convex:/_system/repl/wrappers.js";\n'
  if (c.includes("export default")) return before + c
  // A comment before it does not make it something else.
  const words = /^(?:\s|\/\/[^\n]*\n|\/\*[^]*?\*\/)*(?:const|let|var|if|for|while|return|try|switch|throw|function|async function|class)\b/.test(c)
  return `${before}export default query({ handler: async (ctx) => {\nconst { db, auth, storage } = ctx;\nconst out = await (async () => {\n${words ? c : `return (\n${c}\n);`}\n})();\nreturn out && typeof out.take === "function" && typeof out.collect === "function" ? await out.take(50) : out;\n} });`
}
