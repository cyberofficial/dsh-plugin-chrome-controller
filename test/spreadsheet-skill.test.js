import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const skill = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')

test('spreadsheet skill requires ordered one-action-per-call execution for multi-step user commands', () => {
  assert.match(skill, /### Spreadsheet execution style/u)
  assert.match(skill, /One user command can contain several spreadsheet steps\. Execute it as an ordered chain of separate tool calls, one action after another — do not group the steps\./u)
  assert.match(skill, /One action per call, in the order requested\./u)
  assert.match(skill, /Never put several spreadsheet actions in one call, a parallel tool batch, or a `dsh_browser_sequence`/u)
  assert.match(skill, /A single user instruction is not a reason to stop between routine steps\./u)
  assert.match(skill, /carry out all three in the same turn, in order/u)
  assert.match(skill, /Do not ask the user to split one command into separate messages or to confirm each ordinary step\./u)
  assert.match(skill, /Stop before the next dependent step when state is uncertain\./u)
  assert.match(skill, /Optimize each step, not by merging steps\./u)
  assert.match(skill, /Use the provider's dedicated tool\./u)
  assert.match(skill, /Report the chain once\./u)
  assert.match(skill, /`dsh_browser_sequence` runs page actions only\. Do not try to put workbook or Google Sheets actions into it/u)
  assert.match(skill, /if the user asks “set A1 to 5, then B1 to 10, then resize column B” in one message, use separate calls in this order — edit A1, edit B1, resize column B — verifying each result before the next call/u)
  assert.match(skill, /Do not send them as one grouped request or parallel batch/u)
})