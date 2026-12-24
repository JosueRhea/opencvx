import { Runs } from "@/components/runs"

export const Logs = () => (
  <>
    <h1 className="sr-only">Logs</h1>
    <Runs minutes={60} words="Nothing in the last hour. What functions do appears here at once." />
  </>
)
