import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiError, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"
import { errors } from "../errors"
import { described } from "./metadata"

export const RuntimeManagement = Schema.Struct({
  installation: Schema.Union([Schema.Literal("missing"), Schema.Literal("installed")]),
  managed: Schema.Boolean,
  managedVersion: Schema.NullOr(Schema.String),
  update: Schema.Literal("unknown"),
})

export const RuntimeStatus = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  installed: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  authenticated: Schema.Union([Schema.Boolean, Schema.Literal("unknown")]),
  health: Schema.Union([Schema.Literal("ok"), Schema.Literal("not_installed"), Schema.Literal("not_authenticated"), Schema.Literal("incomplete"), Schema.Literal("unknown")]),
  healthDetail: Schema.NullOr(Schema.String),
  management: RuntimeManagement,
  models: Schema.Array(Schema.String),
  loginSupported: Schema.Boolean,
  installHint: Schema.NullOr(Schema.String),
})

export const RuntimeAuthResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
})

export const RuntimeInstallResult = Schema.Struct({
  ok: Schema.Boolean,
  runtimeId: Schema.String,
  version: Schema.String,
})

export class RuntimeBusyError extends Schema.ErrorClass<RuntimeBusyError>("RuntimeBusyError")(
  { message: Schema.String, runtimeId: Schema.optional(Schema.String) },
  { httpApiStatus: 409 },
) {}

export class RuntimeApiError extends Schema.ErrorClass<RuntimeApiError>("RuntimeApiError")(
  { message: Schema.String, runtimeId: Schema.optional(Schema.String) },
  { httpApiStatus: 400 },
) {}

export const RuntimeApi = HttpApi.make("runtime").add(
  HttpApiGroup.make("runtime")
    .add(
      HttpApiEndpoint.get("list", "/runtime", {
        query: WorkspaceRoutingQuery,
        success: described(Schema.Array(RuntimeStatus), "Runtime statuses"),
      }).annotateMerge(OpenApi.annotations({ identifier: "runtime.list", summary: "List runtimes" })),
      HttpApiEndpoint.get("get", "/runtime/:id", {
        params: { id: Schema.String },
        query: WorkspaceRoutingQuery,
        success: described(RuntimeStatus, "Runtime status"),
        error: errors(RuntimeApiError, HttpApiError.NotFound),
      }).annotateMerge(OpenApi.annotations({ identifier: "runtime.get", summary: "Get runtime" })),
      HttpApiEndpoint.post("refresh", "/runtime/:id/refresh", {
        params: { id: Schema.String },
        query: WorkspaceRoutingQuery,
        success: described(RuntimeStatus, "Refreshed runtime"),
        error: errors(RuntimeApiError, HttpApiError.NotFound),
      }).annotateMerge(OpenApi.annotations({ identifier: "runtime.refresh", summary: "Refresh runtime" })),
      HttpApiEndpoint.post("login", "/runtime/:id/login", {
        params: { id: Schema.String },
        query: WorkspaceRoutingQuery,
        success: described(RuntimeAuthResult, "Official CLI login outcome"),
        error: errors(RuntimeApiError, HttpApiError.NotFound),
      }).annotateMerge(OpenApi.annotations({ identifier: "runtime.login", summary: "Run official CLI login in a PTY" })),
      HttpApiEndpoint.post("logout", "/runtime/:id/logout", {
        params: { id: Schema.String },
        query: WorkspaceRoutingQuery,
        success: described(RuntimeAuthResult, "Official CLI logout outcome"),
        error: errors(RuntimeApiError, HttpApiError.NotFound),
      }).annotateMerge(OpenApi.annotations({ identifier: "runtime.logout", summary: "Run official CLI logout" })),
      HttpApiEndpoint.post("install", "/runtime/:id/install", {
        params: { id: Schema.String },
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ version: Schema.optional(Schema.String) }),
        success: described(RuntimeInstallResult, "Managed runtime install outcome"),
        error: errors(RuntimeApiError, RuntimeBusyError, HttpApiError.NotFound),
      }).annotateMerge(OpenApi.annotations({ identifier: "runtime.install", summary: "Install managed runtime" })),
    )
    .annotateMerge(OpenApi.annotations({ title: "runtime", description: "Agent runtime statuses" }))
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
).annotateMerge(OpenApi.annotations({ title: "opencode experimental HttpApi", version: "0.0.1", description: "Experimental HttpApi surface" }))
