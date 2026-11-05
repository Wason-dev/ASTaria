import { cpus, totalmem, platform, arch } from 'node:os'

// Session validation and budget rules live in modelSettingsCore so a mobile
// build can share them without Node os. This module adds the host probe only.
export * from './modelSettingsCore.mjs'

export function deviceRecommendation(device = { platform: platform(), arch: arch(), memoryGB: Math.round(totalmem() / 1024 ** 3), cpu: cpus()[0]?.model || '未知处理器', logicalCores: cpus().length }) {
  const unified = device.platform === 'darwin' && device.arch === 'arm64'
  const size = device.memoryGB < 16 ? '4B' : device.memoryGB < 24 ? '8B' : device.memoryGB < 48 ? '14B' : '32B'
  const recommendedModel = device.memoryGB >= 8 ? `qwen3:${size.toLowerCase()}` : null
  const moeRecommendations = [
    ...(device.memoryGB >= 32 ? [{ size: '26B / 4B 激活', label: 'Gemma 4 26B-A4B IT QAT · 实机推荐', fit: 'balanced', reason: '按你的实机反馈，输出速度与能力平衡好；实际内存占用取决于量化、上下文和运行时。' }] : []),
    ...(device.memoryGB >= 24 ? [{ size: '20B MoE', label: 'GPT-OSS 20B', fit: 'larger', reason: '稀疏专家模型候选；具体速度、内存和工具调用能力需在本机服务中测试。' }] : []),
    ...(device.memoryGB >= 32 ? [{ size: '30B / 3B 激活', label: 'Qwen3 30B-A3B · MoE', fit: 'larger', reason: '总权重仍需按完整模型估算；激活参数较少不等于显存或内存只需容纳 3B。' }] : []),
    ...(device.memoryGB >= 128 ? [{ size: '120B MoE', label: 'GPT-OSS 120B', fit: 'larger', reason: '高内存候选；实际量化与上下文仍会影响能否加载。' }] : []),
  ]
  return { ...device, recommendedModel, recommendedContextTokens: 32768, acceleration: unified ? 'Apple Silicon 统一内存；加速取决于本地服务的 Metal 配置' : '未检测独立显存；CPU / GPU 加速由本地服务决定', recommendations: [
    ...(recommendedModel ? [{ size, label: `Qwen3 ${size} · 建议从这里开始`, fit: 'recommended', reason: `按 ${device.memoryGB} GB 系统内存估算，优先选 Q4 量化，并保留系统与对话上下文余量。` }] : []),
    ...moeRecommendations,
    { size: device.memoryGB < 12 ? '1B–3B' : '3B–4B', label: '更轻、更省资源', fit: 'lighter', reason: '适合短对话；复杂排程和多步骤工具调用更容易出错，先测试工具兼容性。' },
  ], note: `${recommendedModel ? '默认推荐支持工具调用的 Qwen3。' : '本机内存不足 8 GB，暂不默认推荐本地模型，可使用 API。'}容量估算不等于速度实测；ASTaria 的上下文预算只整理发送历史，建议先在 Ollama/LM Studio 的模型服务中设置 32K 窗口，内存充足时再调高并重载模型。具体工具能力需通过连接测试确认。下载需你确认，本地失败不会回退到云端。` }
}
