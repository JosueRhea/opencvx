import { createBrowserRouter, Navigate, useRouteError } from "react-router"
import { RouterProvider } from "react-router/dom"
import { Failed, Nothing } from "@/components/common"
import { FirstTeam, Shell } from "@/components/shell"
import { InDeployment } from "@/components/workbench"
import { Account, Device } from "@/pages/account"
import { Backups } from "@/pages/backups"
import { Data } from "@/pages/data"
import { Query } from "@/pages/query"
import { DeploymentSettings } from "@/pages/deployment-settings"
import { Domains } from "@/pages/domains"
import { Files } from "@/pages/files"
import { FunctionPage, Functions } from "@/pages/functions"
import { History } from "@/pages/history"
import { Logs } from "@/pages/logs"
import { LogStreams } from "@/pages/log-streams"
import { Overview } from "@/pages/overview"
import { ProjectPage, ProjectSettings } from "@/pages/project"
import { Schedules } from "@/pages/schedules"
import { Invite, Login, Welcome } from "@/pages/sign-in"
import { Audit, Members, Projects, TeamSettings } from "@/pages/team"
import { Usage } from "@/pages/usage"

const Broken = () => <Failed error={useRouteError()} />

const router = createBrowserRouter([
  { path: "/login", element: <Login /> },
  { path: "/welcome/:token", element: <Welcome /> },
  { path: "/invite/:token", element: <Invite /> },
  {
    element: <Shell />,
    errorElement: <Broken />,
    children: [
      {
        errorElement: <Broken />,
        children: [
          { path: "/", element: <FirstTeam /> },
          { path: "/account", element: <Account /> },
          { path: "/device", element: <Device /> },
          { path: "/t/:team", element: <Projects /> },
          { path: "/t/:team/members", element: <Members /> },
          { path: "/t/:team/settings", element: <TeamSettings /> },
          { path: "/t/:team/audit", element: <Audit /> },
          { path: "/t/:team/p/:project", element: <ProjectPage /> },
          { path: "/t/:team/p/:project/settings", element: <ProjectSettings /> },
          {
            path: "/d/:name",
            element: <InDeployment />,
            children: [
              {
                errorElement: <Broken />,
                children: [
                  { index: true, element: <Overview /> },
                  { path: "data", element: <Data /> },
                  { path: "data/:table", element: <Data /> },
                  { path: "functions", element: <Functions /> },
                  { path: "functions/:fn", element: <FunctionPage /> },
                  { path: "usage", element: <Usage /> },
                  { path: "query", element: <Query /> },
                  { path: "logs", element: <Logs /> },
                  { path: "files", element: <Files /> },
                  { path: "schedules", element: <Schedules /> },
                  { path: "backups", element: <Backups /> },
                  { path: "domains", element: <Domains /> },
                  { path: "log-streams", element: <LogStreams /> },
                  { path: "history", element: <History /> },
                  { path: "settings", element: <DeploymentSettings /> },
                ],
              },
            ],
          },
          { path: "/projects", element: <Navigate to="/" replace /> },
          { path: "*", element: <Nothing title="There is no such page" /> },
        ],
      },
    ],
  },
])

export const App = () => <RouterProvider router={router} />
