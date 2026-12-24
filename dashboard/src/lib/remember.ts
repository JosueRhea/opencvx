// What somebody typed, kept in this browser until they sign out: queries and arguments.
import { useState } from "react"

const START = "typed "
const MOST = 20

function read(key: string): string[] {
  try {
    const old = JSON.parse(localStorage.getItem(START + key) ?? "[]") as unknown
    return Array.isArray(old) ? old.filter((x): x is string => typeof x === "string") : []
  } catch {
    return []
  }
}

/// The texts under `key`, the last one first and each once.
export function useTyped(key: string) {
  const [all, setAll] = useState(() => read(key))
  const add = (text: string) => {
    const now = [text, ...read(key).filter((x) => x !== text)].slice(0, MOST)
    setAll(now)
    try {
      localStorage.setItem(START + key, JSON.stringify(now))
    } catch {
      // It is full, or the browser keeps nothing. Then this page alone remembers.
    }
  }
  return [all, add] as const
}

export function forgetTyped() {
  for (const k of Object.keys(localStorage)) if (k.startsWith(START)) localStorage.removeItem(k)
}
