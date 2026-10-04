import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20260913022500_session_list_indexes",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`CREATE INDEX \`session_directory_idx\` ON \`session\` (\`directory\`);`)
      yield* tx.run(`CREATE INDEX \`session_time_updated_idx\` ON \`session\` (\`time_updated\`);`)
      yield* tx.run(`CREATE INDEX \`session_time_archived_idx\` ON \`session\` (\`time_archived\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_message_shell_callid_idx\` ON \`session_message\` (\`session_id\`, json_extract(\`data\`, '$.callID')) WHERE \`type\` = 'shell';`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
