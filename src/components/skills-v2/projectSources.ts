import type { ProjectDiscoverySource } from '../../services/skillApiV2'

export const projectSourceNames: Record<ProjectDiscoverySource, string> = {
  codex: 'Codex', 'claude-code': 'Claude Code', zcode: 'ZCode', antigravity: 'Antigravity',
}
