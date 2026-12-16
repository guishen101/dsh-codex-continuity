/**
 * 用 DSH 自带的 dsh-plugin-market-index 校验器验证 index.json。
 * 校验器与 semver 已提取到 .tools/ 目录（仅开发期使用，不随包发布）。
 */
const validator = await import('../.tools/market-index/lib/index.js')
const fs = await import('node:fs')
const path = await import('node:path')

const file = path.resolve(import.meta.dirname, '..', 'index.json')
const raw = fs.readFileSync(file, 'utf8')
const value = JSON.parse(raw)
const indexUrl = process.argv[2] || 'https://ttmouse-ctrl.github.io/dsh-codex-continuity/index.json'

try {
  const parsed = validator.parseMarketIndex(value, indexUrl)
  console.log('OK: index.json 合法')
  console.log('  格式     ' + parsed.format)
  console.log('  插件数   ' + parsed.plugins.length)
  for (const p of parsed.plugins) {
    const v = p.versions[0]
    console.log(`  ${p.name}@${v.version}`)
    console.log('  安装源   ' + JSON.stringify(v.source))
    console.log('  安装参数 ' + JSON.stringify(validator.marketInstallTarget(p.name, v)))
  }
} catch (error) {
  console.error('FAIL: ' + error.message)
  process.exit(1)
}
