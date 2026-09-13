import { createStore, reconcile } from "solid-js/store"
import { createSimpleContext } from "./helper"
import type { PromptInfo } from "../prompt/history"
import { useTuiStartup } from "./runtime"

export type HomeRoute = {
  type: "home"
  prompt?: PromptInfo
}

export type SessionRoute = {
  type: "session"
  sessionID: string
  prompt?: PromptInfo
}

export type PluginRoute = {
  type: "plugin"
  id: string
  data?: Record<string, unknown>
}

export type ExtensionsRoute = {
  type: "extensions"
  // ponytail: no back-stack in navigate() — the opener captures where to return on Esc
  returnTo?: Route
}

export type Route = HomeRoute | SessionRoute | PluginRoute | ExtensionsRoute

export const { use: useRoute, provider: RouteProvider } = createSimpleContext({
  name: "Route",
  init: (props: { initialRoute?: Route }) => {
    const startup = useTuiStartup()
    const [store, setStore] = createStore<Route>(
      props.initialRoute ?? initialRoute(startup.initialRoute) ?? { type: "home" },
    )

    return {
      get data() {
        return store
      },
      navigate(route: Route) {
        setStore(reconcile(route))
      },
    }
  },
})

function initialRoute(value: unknown): Route | undefined {
  if (!value || typeof value !== "object" || !("type" in value)) return undefined
  if (value.type === "home") return { type: "home" }
  if (value.type === "session" && "sessionID" in value && typeof value.sessionID === "string") {
    return { type: "session", sessionID: value.sessionID }
  }
  if (value.type === "plugin" && "id" in value && typeof value.id === "string") {
    return { type: "plugin", id: value.id }
  }
  return undefined
}

export type RouteContext = ReturnType<typeof useRoute>

function isRouteType<T extends Route["type"]>(route: Route, type: T): route is Extract<Route, { type: T }> {
  return route.type === type
}

export function useRouteData<T extends Route["type"]>(type: T): Extract<Route, { type: T }> {
  const route = useRoute()
  if (!isRouteType(route.data, type)) throw new Error(`Route type mismatch: expected ${type}, got ${route.data.type}`)
  return route.data
}
