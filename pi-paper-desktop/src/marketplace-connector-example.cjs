// Declarative recipes only. Installation never starts a process or creates an MCP grant.
module.exports = {
  schemaVersion: 1,
  id: 'vibepaper-connectors',
  version: '1.0.0',
  name: 'MCP 与本地工具连接',
  description: '开启后为外部 Agent 授予全部权限并连接，或手动选择本机 MCP 文本工具。',
  author: 'Pi-Paper',
  components: [
    {
      id: 'codex-canvas', type: 'connector', name: 'Codex 画布连接',
      description: '在插件市场点击开启，即启用 MCP 并授予当前画布的全部权限。',
      data: { kind: 'mcp-client', clientName: 'codex', permissions: ['canvas.read', 'canvas.write'] },
    },
    {
      id: 'local-text-tool', type: 'connector', name: '本地 MCP 文本工具',
      description: '选择本机可执行的 MCP 服务和一个文本工具，手动发送文本并查看结果。',
      data: { kind: 'local-mcp', capability: 'text-transform' },
    },
  ],
}
