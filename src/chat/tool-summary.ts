/**
 * One-line, human summary of a tool call for the collapsed row (AC-15). The backend already
 * sends an 80-char argument preview (`context`, tui_gateway/server.py::_tool_ctx); we prefer it
 * and fall back to the most telling argument. Never more than one line.
 */
const LABELS: Record<string, string> = {
  terminal: 'Ran a command',
  execute_code: 'Ran code',
  read_file: 'Read a file',
  write_file: 'Wrote a file',
  patch: 'Edited a file',
  search_files: 'Searched files',
  web_search: 'Searched the web',
  web_extract: 'Read a web page',
  browser_exec: 'Drove the browser',
  delegate_task: 'Delegated work',
  todo: 'Updated the task list',
  memory: 'Updated memory',
  clarify: 'Asked a question',
  skill_view: 'Loaded a skill',
  skill_manage: 'Changed a skill',
  vision_analyze: 'Looked at an image',
  image_generate: 'Generated an image',
  send_message: 'Sent a message',
  cronjob: 'Scheduled a job',
  // The chart block's tool, for a client that does not know the block: its row still reads.
  hq_chart: 'Chart'
}

const ARG_KEYS = ['command', 'path', 'query', 'url', 'pattern', 'goal', 'name', 'code', 'text', 'prompt']

export function toolLabel(name: string): string {
  return LABELS[name] ?? name.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())
}

export function oneLine(text: string, max = 80): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export function toolSummary(name: string, args: Record<string, unknown> | undefined, context = ''): string {
  if (context.trim()) return oneLine(context)
  for (const key of ARG_KEYS) {
    const v = args?.[key]
    if (typeof v === 'string' && v.trim()) return oneLine(v)
  }
  return toolLabel(name)
}
