import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { setTimeout as sleep } from "node:timers/promises"

const DEFAULT_SERVER = "https://console.opencode.ai"
const CLIENT_ID = "opencode-cli"

export async function OpencodeAuthPlugin(_input: PluginInput): Promise<Hooks> {
  return {
    auth: {
      provider: "opencode",
      methods: [
        {
          label: "OpenCode Console account",
          type: "oauth",
          authorize: async () => {
            // Request device code
            const deviceResponse = await fetch(`${DEFAULT_SERVER}/auth/device/code`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ client_id: CLIENT_ID }),
            })

            if (!deviceResponse.ok) {
              throw new Error("Failed to initiate device authorization")
            }

            const deviceData = (await deviceResponse.json()) as {
              device_code: string
              user_code: string
              verification_uri_complete: string
              expires_in: number
              interval: number
            }

            const interval = Math.max(deviceData.interval, 1) * 1000

            // Ensure full URL
            const authUrl = deviceData.verification_uri_complete.startsWith("http")
              ? deviceData.verification_uri_complete
              : `${DEFAULT_SERVER}${deviceData.verification_uri_complete}`

            return {
              url: authUrl,
              instructions: `Enter code: ${deviceData.user_code}`,
              method: "auto" as const,
              async callback() {
                while (true) {
                  await sleep(interval)

                  const tokenResponse = await fetch(`${DEFAULT_SERVER}/auth/device/token`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
                      device_code: deviceData.device_code,
                      client_id: CLIENT_ID,
                    }),
                  })

                  if (!tokenResponse.ok) {
                    return { type: "failed" as const }
                  }

                  const tokenData = (await tokenResponse.json()) as
                    | { access_token: string; refresh_token: string; expires_in: number; error?: string }
                    | { error: string }

                  if ("access_token" in tokenData) {
                    return {
                      type: "success" as const,
                      refresh: tokenData.refresh_token,
                      access: tokenData.access_token,
                      expires: Date.now() + tokenData.expires_in * 1000,
                    }
                  }

                  if (tokenData.error === "authorization_pending") continue
                  if (tokenData.error === "slow_down") {
                    await sleep(5000)
                    continue
                  }

                  return { type: "failed" as const }
                }
              },
            }
          },
        },
        {
          label: "API key (service account)",
          type: "api",
        },
      ],
    },
  }
}