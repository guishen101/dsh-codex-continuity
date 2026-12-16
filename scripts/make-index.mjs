/**
 * 生成 DSH 插件市场的 index.json（格式 1）。
 *
 * 用法：
 *   node scripts/make-index.mjs <commit-sha>
 *
 * <commit-sha> 是 GitHub 仓库里发布版本对应的 40 位小写提交 SHA。
 * 先把仓库推送到 GitHub，拿到该提交的 SHA，再运行本脚本。
 * 生成后用 scripts/validate-index.mjs 校验，最后把 index.json 放到站点上。
 */
import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'

const root = path.resolve(import.meta.dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

const sha = (process.argv[2] || '').trim()
if (!/^[0-9a-f]{40}$/.test(sha)) {
  console.error('用法: node scripts/make-index.mjs <40位小写提交SHA>')
  process.exit(1)
}

const repoUrl = pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '')
const publishTimestamp = Math.floor(Date.now() / 1000)

// 图标用 HTTPS 绝对地址（GitHub 仓库索引不能直接引用相对图标）。
const icon = `${repoUrl}/raw/${sha}/icon.svg`

const index = {
  format: 1,
  title: { en: 'DSH Community Plugins', zh: 'DSH 社区插件' },
  description: {
    en: 'Community plugins for DeepSeek Harness.',
    zh: 'DeepSeek Harness 社区插件。',
  },
  metadata: {
    categories: {
      ui: { title: { en: 'User interface', zh: '用户界面' } },
    },
    labels: {},
    sortKeys: {},
  },
  plugins: [
    {
      name: pkg.name,
      title: { en: 'Codex continuity', zh: 'Codex 持续模式' },
      description: {
        en: pkg.description.split(' / ')[1]?.trim() || 'Persistent goal mode for the DSH model menu.',
        zh: pkg.description.split(' / ')[0].trim(),
      },
      icon,
      author: pkg.author,
      homepage: pkg.homepage,
      repository: { url: repoUrl },
      metadata: {
        category: 'ui',
        keywords: pkg.keywords,
        labels: [],
        sortKeys: {},
      },
      versions: [
        {
          version: pkg.version,
          publishTimestamp,
          source: { type: 'git', url: repoUrl, commit: sha },
          engines: { dsh: pkg.engines.dsh },
        },
      ],
    },
  ],
}

const out = path.join(root, 'index.json')
fs.writeFileSync(out, JSON.stringify(index, null, 2) + '\n', 'utf8')
console.log('Wrote ' + out)
console.log('SHA   ' + sha)
console.log('Icon  ' + icon)
