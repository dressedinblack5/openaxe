declare global {
  const OPENAXE_VERSION: string
  const OPENAXE_CHANNEL: string
}

const devStamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")

// Console free-tier gate requires a real semver >= 1.17.0 in User-Agent.
// Dev builds (bun dev) have no OPENAXE_VERSION define, so fall back to the
// current release line instead of 0.0.0 which the gate rejects.
export const InstallationVersion = typeof OPENAXE_VERSION === "string" ? OPENAXE_VERSION : `1.22.0-local-${devStamp}`
export const InstallationChannel = typeof OPENAXE_CHANNEL === "string" ? OPENAXE_CHANNEL : "local"
export const InstallationLocal = InstallationChannel === "local"
